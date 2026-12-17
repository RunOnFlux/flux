const { expect } = require('chai');
const sinon = require('sinon');
const { resetGlobalState } = require('./fixtures/globalState');
const proxyquire = require('proxyquire').noCallThru();

describe('ownLocationLapse tests', () => {
  const EXPIRY_MS = 7500 * 1000;
  const MARGIN_MS = 15000;
  const OWN = '192.168.1.1:16127';
  let ownLocationLapse;
  let globalState;
  let appUninstallerStub;
  let installedApps;
  let findInDatabaseStub;
  let placementsOf;
  let clock;

  const installed = (...names) => installedApps.resolves({ status: 'success', data: names.map((name) => ({ name })) });
  const removed = () => appUninstallerStub.removeAppLocally.getCalls().map((call) => call.args[0]);

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    globalState = resetGlobalState();
    globalState.bootAppsDecided = true;
    appUninstallerStub = {
      removeAppLocally: sinon.stub().resolves('removed'),
      finishRemoval: sinon.stub(),
    };
    installedApps = sinon.stub();
    installed('AppA', 'AppB');
    findInDatabaseStub = sinon.stub().resolves([]);
    placementsOf = sinon.stub().resolves(new Map());
    ownLocationLapse = proxyquire('../../ZelBack/src/services/appLifecycle/ownLocationLapse', {
      config: { database: { appsglobal: { database: 'globalapps', collections: { appsLocations: 'appsLocations' } } } },
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../dbHelper': {
        databaseConnection: () => ({ db: () => ({}) }),
        findInDatabase: findInDatabaseStub,
      },
      '../fluxNetworkHelper': { waitForLocalSocketAddress: sinon.stub().resolves(OWN) },
      '../utils/globalState': globalState,
      '../utils/fluxEventBus': { publish: sinon.stub() },
      '../utils/removalOutcome': { RemovalOutcome: { REMOVED: 'removed', NOT_INSTALLED: 'notInstalled' } },
      '../utils/appConstants': { RUNNING_EXPIRY_MS: EXPIRY_MS },
      '../appQuery/appQueryService': { installedApps },
      '../appManagement/appPlacements': { placementsOf },
      './appUninstaller': appUninstallerStub,
      './bootKeptApps': { LAPSE_MARGIN_MS: MARGIN_MS },
    });
  });

  afterEach(() => {
    ownLocationLapse.stop();
    clock.restore();
    sinon.restore();
  });

  it('removes the apps an announcement named the margin before its records lapse, and announces the removals', async () => {
    ownLocationLapse.watch(Date.now(), ['AppA', 'AppB']);

    await clock.tickAsync(EXPIRY_MS - MARGIN_MS - 1);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(1);

    expect(removed()).to.deep.equal(['AppA', 'AppB']);
    sinon.assert.calledWithExactly(appUninstallerStub.removeAppLocally, 'AppA', null, true, true, true);
  });

  it('removes nothing while each announcement renews the records before they lapse', async () => {
    ownLocationLapse.watch(Date.now(), ['AppA', 'AppB']);
    await clock.tickAsync(EXPIRY_MS / 2);
    ownLocationLapse.watch(Date.now(), ['AppA', 'AppB']);
    await clock.tickAsync(EXPIRY_MS / 2);
    ownLocationLapse.watch(Date.now(), ['AppA', 'AppB']);

    await clock.tickAsync(EXPIRY_MS - MARGIN_MS - 1);

    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
  });

  it('times the lapse from the newest announcement, whatever order they are watched in', async () => {
    const newest = Date.now();
    ownLocationLapse.watch(newest, ['AppA']);
    ownLocationLapse.watch(newest - 60000, ['AppA']);

    await clock.tickAsync(EXPIRY_MS - MARGIN_MS - 60000);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(60000);

    expect(removed()).to.deep.equal(['AppA']);
  });

  it('removes only the apps the newest announcement named that are still installed', async () => {
    installed('AppA');
    ownLocationLapse.watch(Date.now(), ['AppA', 'AppB']);

    await clock.tickAsync(EXPIRY_MS);

    expect(removed()).to.deep.equal(['AppA']);
  });

  it('leaves an app this node took again after the announcement, which names another install', async () => {
    const announcedAt = Date.now();
    placementsOf.resolves(new Map([['AppA', new Date(announcedAt + 60000)], ['AppB', new Date(announcedAt - 60000)]]));
    ownLocationLapse.watch(announcedAt, ['AppA', 'AppB']);

    await clock.tickAsync(EXPIRY_MS);

    expect(removed()).to.deep.equal(['AppB']);
  });

  it('leaves an app boot keeps, and one departing, to what holds them', async () => {
    globalState.keptApps.set('AppA', Symbol('boot'));
    globalState.departingApps.enter('AppB');
    ownLocationLapse.watch(Date.now(), ['AppA', 'AppB']);

    try {
      await clock.tickAsync(EXPIRY_MS);

      sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    } finally {
      globalState.departingApps.leave('AppB');
    }
  });

  it('finishes a removal that did not, and holds the app as departing only while it removes it', async () => {
    let departingDuring;
    appUninstallerStub.removeAppLocally.callsFake(async (name) => {
      departingDuring = globalState.departingApps.has(name);
      return 'failed';
    });
    ownLocationLapse.watch(Date.now(), ['AppA']);
    installed('AppA');

    await clock.tickAsync(EXPIRY_MS);

    expect(departingDuring).to.equal(true);
    expect(globalState.departingApps.has('AppA')).to.equal(false);
    sinon.assert.calledOnceWithExactly(appUninstallerStub.finishRemoval, 'AppA', true, true);
  });

  it('judges the lapse again after a read of the installed apps that fails', async () => {
    installedApps.onFirstCall().rejects(new Error('database gone'));
    ownLocationLapse.watch(Date.now(), ['AppA']);

    await clock.tickAsync(EXPIRY_MS);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(60000);

    expect(removed()).to.deep.equal(['AppA']);
  });

  it('waits on when the wall clock stepped back after the watch was armed', async () => {
    ownLocationLapse.watch(Date.now(), ['AppA']);
    await clock.tickAsync(EXPIRY_MS - MARGIN_MS - 10000);
    clock.setSystemTime(Date.now() - 60000);

    await clock.tickAsync(10000);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(60000);

    expect(removed()).to.deep.equal(['AppA']);
  });

  describe('started at boot', () => {
    it('watches the newest announcement this node\'s records hold, and the apps it named', async () => {
      const newest = Date.now() - 60000;
      findInDatabaseStub.resolves([
        { name: 'AppA', broadcastedAt: new Date(newest) },
        { name: 'AppB', broadcastedAt: new Date(newest) },
        { name: 'AppOld', broadcastedAt: new Date(newest - 3600000) },
      ]);
      installed('AppA', 'AppB', 'AppOld');

      await ownLocationLapse.start();
      sinon.assert.calledOnceWithMatch(findInDatabaseStub, sinon.match.any, 'appsLocations', { ip: OWN });
      await clock.tickAsync(EXPIRY_MS - MARGIN_MS - 60000 - 1);
      sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
      await clock.tickAsync(1000);

      expect(removed()).to.deep.equal(['AppA', 'AppB']);
    });

    it('times the lapse from the records\' own expiry, which a shutdown the network heard shortened', async () => {
      const newest = Date.now() - 60000;
      findInDatabaseStub.resolves([{ name: 'AppA', broadcastedAt: new Date(newest), expireAt: new Date(Date.now() + 420000) }]);
      installed('AppA');

      await ownLocationLapse.start();
      await clock.tickAsync(420000 - MARGIN_MS - 1);
      sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
      await clock.tickAsync(1000);

      expect(removed()).to.deep.equal(['AppA']);
    });

    it('arms without waiting for boot to decide the installed apps', async () => {
      sinon.stub(globalState, 'waitForBootAppsDecided').returns(new Promise(() => {}));
      findInDatabaseStub.resolves([{ name: 'AppA', broadcastedAt: new Date(Date.now()) }]);
      installed('AppA');

      await ownLocationLapse.start();
      await clock.tickAsync(EXPIRY_MS);

      expect(removed()).to.deep.equal(['AppA']);
    });

    it('watches nothing when this node holds no record of its own', async () => {
      await ownLocationLapse.start();
      await clock.tickAsync(2 * EXPIRY_MS);

      sinon.assert.notCalled(installedApps);
    });
  });
});
