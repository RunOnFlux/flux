const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

chai.use(chaiAsPromised);
const { expect } = chai;

describe('appNetworkLinker tests', () => {
  let appNetworkLinker;
  let dbHelperStub;
  let dockerServiceStub;
  let registryManagerStub;
  let logStub;

  const configStub = {
    database: {
      appslocal: { database: 'localapps' },
    },
  };

  const appConstantsStub = {
    localAppsInformation: 'localAppsInformation',
    APP_NAME_REGEX: /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/,
  };

  beforeEach(() => {
    dbHelperStub = {
      databaseConnection: sinon.stub().returns({ db: sinon.stub().returns('appsDB') }),
      findOneInDatabase: sinon.stub(),
      findInDatabase: sinon.stub(),
    };
    dockerServiceStub = {
      appDockerNetworkConnect: sinon.stub().resolves(),
      getAppContainerNames: sinon.stub().resolves([]),
    };
    registryManagerStub = {
      getApplicationSpecifications: sinon.stub(),
    };
    logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };

    appNetworkLinker = proxyquire('../../ZelBack/src/services/appLifecycle/appNetworkLinker', {
      config: configStub,
      '../dbHelper': dbHelperStub,
      '../dockerService': dockerServiceStub,
      '../appDatabase/registryManager': registryManagerStub,
      '../../lib/log': logStub,
      '../utils/appConstants': appConstantsStub,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('parseNetworkWith', () => {
    it('returns [] when description is not a string', () => {
      expect(appNetworkLinker.parseNetworkWith(undefined)).to.eql([]);
      expect(appNetworkLinker.parseNetworkWith(null)).to.eql([]);
      expect(appNetworkLinker.parseNetworkWith(123)).to.eql([]);
      expect(appNetworkLinker.parseNetworkWith('')).to.eql([]);
    });

    it('returns [] when no token is present', () => {
      expect(appNetworkLinker.parseNetworkWith('just a normal description')).to.eql([]);
    });

    it('parses an unquoted token embedded in free text', () => {
      expect(appNetworkLinker.parseNetworkWith('My great app. networkWith:[appA,appB]')).to.eql(['appA', 'appB']);
    });

    it('parses a quoted JSON-style token', () => {
      expect(appNetworkLinker.parseNetworkWith('text networkWith:["appA","appB"]')).to.eql(['appA', 'appB']);
    });

    it('tolerates spaces, the = separator and a case-insensitive key', () => {
      expect(appNetworkLinker.parseNetworkWith('NETWORKWITH = [ appA , appB ]')).to.eql(['appA', 'appB']);
    });

    it('drops invalid names and deduplicates', () => {
      expect(appNetworkLinker.parseNetworkWith('networkWith:[appA,appA,bad name,inv@lid,appB]')).to.eql(['appA', 'appB']);
    });

    it('returns [] for empty brackets', () => {
      expect(appNetworkLinker.parseNetworkWith('networkWith:[]')).to.eql([]);
    });

    it('returns [] when brackets are missing (malformed)', () => {
      expect(appNetworkLinker.parseNetworkWith('networkWith:appA,appB')).to.eql([]);
    });

    it('does not match networkWith embedded inside a larger word', () => {
      expect(appNetworkLinker.parseNetworkWith('mynetworkWith:[appA]')).to.eql([]);
    });

    it('accepts app names containing internal hyphens', () => {
      expect(appNetworkLinker.parseNetworkWith('networkWith:[my-app]')).to.eql(['my-app']);
    });
  });

  describe('getLinkedApps', () => {
    it('excludes a self-reference to the app itself', () => {
      const specs = { name: 'appA', description: 'networkWith:[appA,appB]' };
      expect(appNetworkLinker.getLinkedApps(specs)).to.eql(['appB']);
    });

    it('returns [] when the app has no name', () => {
      expect(appNetworkLinker.getLinkedApps({ description: 'networkWith:[appB]' })).to.eql([]);
    });

    it('returns [] for a falsy app spec', () => {
      expect(appNetworkLinker.getLinkedApps(null)).to.eql([]);
    });
  });

  describe('checkAppNetworkRequirements', () => {
    it('resolves true and touches no database when there are no linked apps', async () => {
      const result = await appNetworkLinker.checkAppNetworkRequirements({ name: 'appB', description: 'plain text', owner: 'owner1' });
      expect(result).to.equal(true);
      sinon.assert.notCalled(dbHelperStub.findOneInDatabase);
    });

    it('throws when a linked app is not installed locally', async () => {
      dbHelperStub.findOneInDatabase.resolves(null);
      await expect(appNetworkLinker.checkAppNetworkRequirements({ name: 'appB', description: 'networkWith:[appA]', owner: 'owner1' }))
        .to.be.rejectedWith(/is not installed on this node/);
    });

    it('throws when a linked app is owned by a different owner', async () => {
      dbHelperStub.findOneInDatabase.resolves({ name: 'appA', owner: 'owner2' });
      await expect(appNetworkLinker.checkAppNetworkRequirements({ name: 'appB', description: 'networkWith:[appA]', owner: 'owner1' }))
        .to.be.rejectedWith(/owned by a different owner/);
    });

    it('resolves true when every linked app is installed with the same owner', async () => {
      dbHelperStub.findOneInDatabase.resolves({ name: 'appA', owner: 'owner1' });
      const result = await appNetworkLinker.checkAppNetworkRequirements({ name: 'appB', description: 'networkWith:[appA]', owner: 'owner1' });
      expect(result).to.equal(true);
    });
  });

  describe('joinableApps', () => {
    const appB = { name: 'appB', owner: 'owner1', description: 'networkWith:[appA,appC]' };

    it('names the linked apps installed here that its owner holds', async () => {
      dbHelperStub.findInDatabase.resolves([{ name: 'appA', owner: 'owner1' }, { name: 'appC', owner: 'owner2' }]);
      expect(await appNetworkLinker.joinableApps(appB)).to.eql(['appA']);
      expect(dbHelperStub.findInDatabase.firstCall.args[2]).to.eql({ name: { $in: ['appA', 'appC'] } });
    });

    it('reads nothing for an app with no links', async () => {
      expect(await appNetworkLinker.joinableApps({ ...appB, description: 'plain' })).to.eql([]);
      sinon.assert.notCalled(dbHelperStub.findInDatabase);
    });

    it('rejects when the installed apps cannot be read', async () => {
      dbHelperStub.findInDatabase.rejects(new Error('db unavailable'));
      await expect(appNetworkLinker.joinableApps(appB)).to.be.rejectedWith('db unavailable');
    });
  });

  describe('connectComponentToLinkedApps', () => {
    it('does nothing when the app declares no network links', async () => {
      await appNetworkLinker.connectComponentToLinkedApps('fluxweb_appB', { name: 'appB', description: 'plain text' });
      sinon.assert.notCalled(dockerServiceStub.appDockerNetworkConnect);
    });

    it('connects the container to every linked app network', async () => {
      await appNetworkLinker.connectComponentToLinkedApps('fluxweb_appB', { name: 'appB', description: 'networkWith:[appA,appC]' });
      sinon.assert.calledWith(dockerServiceStub.appDockerNetworkConnect, 'fluxweb_appB', 'fluxDockerNetwork_appA');
      sinon.assert.calledWith(dockerServiceStub.appDockerNetworkConnect, 'fluxweb_appB', 'fluxDockerNetwork_appC');
    });

    it('propagates a connection failure so the install is rolled back', async () => {
      dockerServiceStub.appDockerNetworkConnect.rejects(new Error('docker boom'));
      await expect(appNetworkLinker.connectComponentToLinkedApps('c', { name: 'appB', description: 'networkWith:[appA]' }))
        .to.be.rejectedWith('docker boom');
    });
  });

  describe('reconnectLinkedApps', () => {
    it('reconnects only the apps that are networked with the given app', async () => {
      dbHelperStub.findInDatabase.resolves([
        { name: 'appB', description: 'networkWith:[appA]' },
        { name: 'appC', description: 'no links here' },
        { name: 'appA', description: 'networkWith:[appA]' },
      ]);
      dockerServiceStub.getAppContainerNames.withArgs('appB').resolves(['fluxweb_appB', 'fluxapi_appB']);
      dockerServiceStub.getAppContainerNames.withArgs('appC').resolves(['fluxweb_appC']);

      await appNetworkLinker.reconnectLinkedApps('appA');

      sinon.assert.calledWith(dockerServiceStub.appDockerNetworkConnect, 'fluxweb_appB', 'fluxDockerNetwork_appA');
      sinon.assert.calledWith(dockerServiceStub.appDockerNetworkConnect, 'fluxapi_appB', 'fluxDockerNetwork_appA');
      expect(dockerServiceStub.appDockerNetworkConnect.calledWith('fluxweb_appC')).to.equal(false);
    });

    it('does not reconnect an app owned by someone other than the owner of the given app', async () => {
      dbHelperStub.findInDatabase.resolves([
        { name: 'appA', owner: 'owner1' },
        { name: 'appB', owner: 'owner2', description: 'networkWith:[appA]' },
      ]);
      dockerServiceStub.getAppContainerNames.withArgs('appB').resolves(['fluxweb_appB']);

      await appNetworkLinker.reconnectLinkedApps('appA');

      sinon.assert.notCalled(dockerServiceStub.appDockerNetworkConnect);
    });

    it('does not throw when the database read fails, and reconnects once a later read succeeds', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      dbHelperStub.findInDatabase.rejects(new Error('db down'));
      await expect(appNetworkLinker.reconnectLinkedApps('appA')).to.not.be.rejected;
      await expect(appNetworkLinker.reconnectLinkedApps('appA')).to.not.be.rejected;

      dbHelperStub.findInDatabase.resolves([{ name: 'appB', description: 'networkWith:[appA]' }]);
      dockerServiceStub.getAppContainerNames.withArgs('appB').resolves(['fluxweb_appB']);
      await clock.tickAsync(30 * 1000);

      sinon.assert.calledOnceWithExactly(dockerServiceStub.appDockerNetworkConnect, 'fluxweb_appB', 'fluxDockerNetwork_appA');
    });
  });

  describe('findLinkedAppLogCollector', () => {
    it('returns null when there are no linked apps', async () => {
      const result = await appNetworkLinker.findLinkedAppLogCollector({ name: 'appB', description: 'no token' });
      expect(result).to.equal(null);
      sinon.assert.notCalled(registryManagerStub.getApplicationSpecifications);
    });

    it('returns the first linked app exposing a LOG=COLLECT component', async () => {
      registryManagerStub.getApplicationSpecifications.withArgs('appA').resolves({
        name: 'appA',
        compose: [
          { name: 'web', environmentParameters: ['FOO=BAR'] },
          { name: 'logsink', environmentParameters: ['LOG=COLLECT'] },
        ],
      });

      const result = await appNetworkLinker.findLinkedAppLogCollector({
        name: 'appB',
        description: 'networkWith:[appA]',
      });

      expect(result).to.eql({ linkedAppName: 'appA', collectorComponentName: 'logsink' });
    });

    it('skips a linked app another owner holds', async () => {
      registryManagerStub.getApplicationSpecifications.withArgs('appA').resolves({
        name: 'appA',
        owner: 'owner1',
        compose: [{ name: 'logsink', environmentParameters: ['LOG=COLLECT'] }],
      });

      const result = await appNetworkLinker.findLinkedAppLogCollector({
        name: 'appB',
        owner: 'owner2',
        description: 'networkWith:[appA]',
      });

      expect(result).to.equal(null);
    });

    it('accepts the legacy enviromentParameters (typo) field', async () => {
      registryManagerStub.getApplicationSpecifications.withArgs('appA').resolves({
        name: 'appA',
        compose: [{ name: 'logsink', enviromentParameters: ['LOG=COLLECT'] }],
      });

      const result = await appNetworkLinker.findLinkedAppLogCollector({
        name: 'appB',
        description: 'networkWith:[appA]',
      });

      expect(result).to.eql({ linkedAppName: 'appA', collectorComponentName: 'logsink' });
    });

    it('skips linked apps with blanked compose (enterprise on non-Arcane)', async () => {
      registryManagerStub.getApplicationSpecifications.withArgs('appA').resolves({ name: 'appA', compose: [] });
      registryManagerStub.getApplicationSpecifications.withArgs('appC').resolves({
        name: 'appC',
        compose: [{ name: 'collector', environmentParameters: ['LOG=COLLECT'] }],
      });

      const result = await appNetworkLinker.findLinkedAppLogCollector({
        name: 'appB',
        description: 'networkWith:[appA,appC]',
      });

      expect(result).to.eql({ linkedAppName: 'appC', collectorComponentName: 'collector' });
    });

    it('returns null when no linked app exposes a LOG=COLLECT component', async () => {
      registryManagerStub.getApplicationSpecifications.withArgs('appA').resolves({
        name: 'appA',
        compose: [{ name: 'web', environmentParameters: ['FOO=BAR'] }],
      });

      const result = await appNetworkLinker.findLinkedAppLogCollector({
        name: 'appB',
        description: 'networkWith:[appA]',
      });

      expect(result).to.equal(null);
    });

    it('continues past a spec lookup that throws', async () => {
      registryManagerStub.getApplicationSpecifications.withArgs('appA').rejects(new Error('db down'));
      registryManagerStub.getApplicationSpecifications.withArgs('appC').resolves({
        name: 'appC',
        compose: [{ name: 'collector', environmentParameters: ['LOG=COLLECT'] }],
      });

      const result = await appNetworkLinker.findLinkedAppLogCollector({
        name: 'appB',
        description: 'networkWith:[appA,appC]',
      });

      expect(result).to.eql({ linkedAppName: 'appC', collectorComponentName: 'collector' });
    });
  });

  describe('reconcileAllAppNetworkLinks', () => {
    it('connects every linked app to each of its linked app networks', async () => {
      dbHelperStub.findInDatabase.resolves([
        { name: 'appA', owner: 'owner1' },
        { name: 'appB', owner: 'owner1', description: 'networkWith:[appA]' },
        { name: 'appC', owner: 'owner1', description: 'plain' },
      ]);
      dockerServiceStub.getAppContainerNames.withArgs('appB').resolves(['fluxweb_appB']);

      await appNetworkLinker.reconcileAllAppNetworkLinks();

      sinon.assert.calledWith(dockerServiceStub.appDockerNetworkConnect, 'fluxweb_appB', 'fluxDockerNetwork_appA');
    });

    it('does not connect an app to the network of an app another owner holds', async () => {
      dbHelperStub.findInDatabase.resolves([
        { name: 'appA', owner: 'owner1' },
        { name: 'appB', owner: 'owner2', description: 'networkWith:[appA]' },
      ]);
      dockerServiceStub.getAppContainerNames.withArgs('appB').resolves(['fluxweb_appB']);

      await appNetworkLinker.reconcileAllAppNetworkLinks();

      sinon.assert.notCalled(dockerServiceStub.appDockerNetworkConnect);
    });

    it('does not connect an app to the network of an app that is not installed', async () => {
      dbHelperStub.findInDatabase.resolves([
        { name: 'appB', owner: 'owner1', description: 'networkWith:[appA]' },
      ]);
      dockerServiceStub.getAppContainerNames.withArgs('appB').resolves(['fluxweb_appB']);

      await appNetworkLinker.reconcileAllAppNetworkLinks();

      sinon.assert.notCalled(dockerServiceStub.appDockerNetworkConnect);
    });

    it('does not throw when the database read fails, and retries with a growing delay until a read succeeds', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'] });
      dbHelperStub.findInDatabase.rejects(new Error('db down'));
      await expect(appNetworkLinker.reconcileAllAppNetworkLinks()).to.not.be.rejected;

      await clock.tickAsync(30 * 1000);
      expect(dbHelperStub.findInDatabase.callCount).to.equal(2);
      await clock.tickAsync(30 * 1000);
      expect(dbHelperStub.findInDatabase.callCount, 'the second retry waits 60 s').to.equal(2);

      dbHelperStub.findInDatabase.resolves([{ name: 'appA' }, { name: 'appB', description: 'networkWith:[appA]' }]);
      dockerServiceStub.getAppContainerNames.withArgs('appB').resolves(['fluxweb_appB']);
      await clock.tickAsync(30 * 1000);

      sinon.assert.calledOnceWithExactly(dockerServiceStub.appDockerNetworkConnect, 'fluxweb_appB', 'fluxDockerNetwork_appA');
      await clock.tickAsync(60 * 60 * 1000);
      expect(dbHelperStub.findInDatabase.callCount, 'nothing runs after a read succeeds').to.equal(3);
    });
  });
});
