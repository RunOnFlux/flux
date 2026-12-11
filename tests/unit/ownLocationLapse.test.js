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
  const record = (name, broadcastedAt, expireAt = broadcastedAt + EXPIRY_MS) => ({ name, broadcastedAt: new Date(broadcastedAt), expireAt: new Date(expireAt) });

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    globalState = resetGlobalState();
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
      '../utils/appConstants': { RUNNING_EXPIRY_MS: EXPIRY_MS, LAPSE_MARGIN_MS: MARGIN_MS },
      '../appQuery/appQueryService': { installedApps },
      '../appManagement/appsRuntimeState': { placementsOf },
      './appUninstaller': appUninstallerStub,
    });
    ownLocationLapse.bootDecided();
  });

  afterEach(() => {
    ownLocationLapse.stop();
    clock.restore();
    sinon.restore();
  });

  it('removes each app the margin before its own record lapses, and announces the removal', async () => {
    const now = Date.now();
    findInDatabaseStub.resolves([record('AppA', now, now + 60000), record('AppB', now, now + 3600000)]);
    await ownLocationLapse.start();
    sinon.assert.calledOnceWithMatch(findInDatabaseStub, sinon.match.any, 'appsLocations', { ip: OWN });

    await clock.tickAsync(60000 - MARGIN_MS - 1);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(1);

    expect(removed(), 'the app whose record runs on was removed with the other').to.deep.equal(['AppA']);
    sinon.assert.calledWithExactly(appUninstallerStub.removeAppLocally, 'AppA', null, true, true, true);
    await clock.tickAsync(3600000);
    expect(removed()).to.deep.equal(['AppA', 'AppB']);
  });

  it('removes nothing while each announcement renews the records before they lapse', async () => {
    ownLocationLapse.announced(Date.now(), ['AppA', 'AppB']);
    await clock.tickAsync(EXPIRY_MS / 2);
    ownLocationLapse.announced(Date.now(), ['AppA', 'AppB']);
    await clock.tickAsync(EXPIRY_MS / 2);
    ownLocationLapse.announced(Date.now(), ['AppA', 'AppB']);

    await clock.tickAsync(EXPIRY_MS - MARGIN_MS - 1);

    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
  });

  it('renews only the apps an announcement named', async () => {
    ownLocationLapse.announced(Date.now(), ['AppA', 'AppB']);
    await clock.tickAsync(EXPIRY_MS / 2);
    ownLocationLapse.announced(Date.now(), ['AppB']);

    await clock.tickAsync(EXPIRY_MS / 2);

    expect(removed()).to.deep.equal(['AppA']);
  });

  it('times each lapse from the newest record of the app, whatever order they come in', async () => {
    const newest = Date.now();
    ownLocationLapse.announced(newest, ['AppA']);
    ownLocationLapse.announced(newest - 60000, ['AppA']);

    await clock.tickAsync(EXPIRY_MS - MARGIN_MS - 1);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(1);

    expect(removed()).to.deep.equal(['AppA']);
  });

  it('holds an app as departing from the moment its lapse runs out, and an announcement inside the margin renews nothing', async () => {
    let finish;
    appUninstallerStub.removeAppLocally.returns(new Promise((done) => { finish = done; }));
    ownLocationLapse.announced(Date.now(), ['AppA']);

    await clock.tickAsync(EXPIRY_MS - MARGIN_MS);
    expect(globalState.departingApps.has('AppA')).to.equal(true);
    ownLocationLapse.announced(Date.now(), ['AppA']);
    await clock.tickAsync(0);
    expect(removed()).to.deep.equal(['AppA']);

    finish('removed');
    await clock.tickAsync(0);
    expect(globalState.departingApps.has('AppA')).to.equal(false);
  });

  it('removes an app only once boot has handed its apps over, a lapse due meanwhile renewed by nothing', async () => {
    ownLocationLapse.stop();
    ownLocationLapse.announced(Date.now(), ['AppA']);

    await clock.tickAsync(EXPIRY_MS);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    ownLocationLapse.announced(Date.now(), ['AppA']);

    ownLocationLapse.bootDecided();
    await clock.tickAsync(0);
    expect(removed()).to.deep.equal(['AppA']);
  });

  it('removes only apps still installed, and lets the others go', async () => {
    installed('AppA');
    ownLocationLapse.announced(Date.now(), ['AppA', 'AppB']);

    await clock.tickAsync(EXPIRY_MS);

    expect(removed()).to.deep.equal(['AppA']);
    expect(globalState.departingApps.has('AppB')).to.equal(false);
  });

  it('leaves an app this node took again after the record, which is another install', async () => {
    const announcedAt = Date.now();
    placementsOf.resolves(new Map([['AppA', new Date(announcedAt + 60000)], ['AppB', new Date(announcedAt - 60000)]]));
    ownLocationLapse.announced(announcedAt, ['AppA', 'AppB']);

    await clock.tickAsync(EXPIRY_MS);

    expect(removed()).to.deep.equal(['AppB']);
  });

  it('leaves an app boot decided to remove, whose lapse ran out before boot handed its apps over, to boot', async () => {
    ownLocationLapse.stop();
    ownLocationLapse.announced(Date.now(), ['AppA']);
    await clock.tickAsync(EXPIRY_MS);
    globalState.departingApps.enter('AppA');

    ownLocationLapse.bootDecided();
    await clock.tickAsync(0);

    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    globalState.departingApps.leave('AppA');
    expect(globalState.departingApps.has('AppA')).to.equal(false);
  });

  it('leaves an app another removal holds to that removal', async () => {
    globalState.departingApps.enter('AppB');
    ownLocationLapse.announced(Date.now(), ['AppA', 'AppB']);

    try {
      await clock.tickAsync(EXPIRY_MS);

      expect(removed()).to.deep.equal(['AppA']);
    } finally {
      globalState.departingApps.leave('AppB');
    }
    expect(globalState.departingApps.has('AppB')).to.equal(false);
  });

  it('finishes a removal that did not', async () => {
    appUninstallerStub.removeAppLocally.resolves('failed');
    installed('AppA');
    ownLocationLapse.announced(Date.now(), ['AppA']);

    await clock.tickAsync(EXPIRY_MS);

    expect(globalState.departingApps.has('AppA')).to.equal(false);
    sinon.assert.calledOnceWithExactly(appUninstallerStub.finishRemoval, 'AppA', true, true);
  });

  it('judges a lapse whose installed apps could not be read again once the local database answers', async () => {
    installedApps.onFirstCall().callsFake(async () => {
      globalState.localDatabase.close('no answer');
      throw new Error('database gone');
    });
    ownLocationLapse.announced(Date.now(), ['AppA']);

    await clock.tickAsync(EXPIRY_MS * 2);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    globalState.localDatabase.open('answered');
    await clock.tickAsync(0);

    expect(removed()).to.deep.equal(['AppA']);
  });

  it('judges a lapse again a minute after the local database answered the read of the installed apps with an error, and acts on later lapses', async () => {
    installedApps.onFirstCall().resolves({ status: 'error', data: { message: 'unreadable' } });
    ownLocationLapse.announced(Date.now(), ['AppA']);

    await clock.tickAsync(EXPIRY_MS - MARGIN_MS);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    expect(globalState.departingApps.has('AppA')).to.equal(true);
    await clock.tickAsync(ownLocationLapse.READ_RETRY_MS);
    expect(removed()).to.deep.equal(['AppA']);

    ownLocationLapse.announced(Date.now(), ['AppB']);
    await clock.tickAsync(EXPIRY_MS - MARGIN_MS);
    expect(removed()).to.deep.equal(['AppA', 'AppB']);
  });

  it('reads this node\'s records again a minute after a read that failed, and arms their lapses', async () => {
    findInDatabaseStub.onFirstCall().rejects(new Error('interrupted'));
    findInDatabaseStub.resolves([record('AppA', Date.now())]);
    await ownLocationLapse.start();
    sinon.assert.calledOnce(findInDatabaseStub);

    await clock.tickAsync(ownLocationLapse.READ_RETRY_MS);
    sinon.assert.calledTwice(findInDatabaseStub);
    await clock.tickAsync(EXPIRY_MS);
    expect(removed()).to.deep.equal(['AppA']);
  });

  it('reads this node\'s records again once the local database answers after a read it did not answer', async () => {
    findInDatabaseStub.onFirstCall().callsFake(async () => {
      globalState.localDatabase.close('no answer');
      throw new Error('database gone');
    });
    findInDatabaseStub.resolves([record('AppA', Date.now())]);
    await ownLocationLapse.start();

    await clock.tickAsync(ownLocationLapse.READ_RETRY_MS * 2);
    sinon.assert.calledOnce(findInDatabaseStub);
    globalState.localDatabase.open('answered');
    await clock.tickAsync(0);
    sinon.assert.calledTwice(findInDatabaseStub);
  });

  it('arms nothing until the local database answers', async () => {
    globalState.localDatabase.close('no answer');
    findInDatabaseStub.resolves([record('AppA', Date.now())]);
    const started = ownLocationLapse.start();
    await clock.tickAsync(0);
    sinon.assert.notCalled(findInDatabaseStub);

    globalState.localDatabase.open('answered');
    await started;
    sinon.assert.calledOnce(findInDatabaseStub);
  });

  it('waits on when the wall clock stepped back after the lapse was armed', async () => {
    ownLocationLapse.announced(Date.now(), ['AppA']);
    await clock.tickAsync(EXPIRY_MS - MARGIN_MS - 10000);
    clock.setSystemTime(Date.now() - 60000);

    await clock.tickAsync(10000);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(60000);

    expect(removed()).to.deep.equal(['AppA']);
  });

  it('arms nothing when this node holds no record of its own', async () => {
    await ownLocationLapse.start();
    await clock.tickAsync(2 * EXPIRY_MS);

    sinon.assert.notCalled(installedApps);
  });

  describe('outlastsMargin', () => {
    it('holds a record that lapses after the margin, and none that lapses within it', () => {
      expect(ownLocationLapse.outlastsMargin(Date.now() + MARGIN_MS + 1)).to.equal(true);
      expect(ownLocationLapse.outlastsMargin(Date.now() + MARGIN_MS)).to.equal(false);
      expect(ownLocationLapse.outlastsMargin(0)).to.equal(false);
    });
  });
});
