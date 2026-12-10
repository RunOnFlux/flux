const { expect } = require('chai');
const sinon = require('sinon');
const { resetGlobalState } = require('./fixtures/globalState');
const proxyquire = require('proxyquire').noCallThru();

describe('bootKeptApps tests', () => {
  let bootKeptApps;
  let globalState;
  let appUninstallerStub;
  let clock;
  const lapsesIn = (ms) => Date.now() + ms;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    globalState = resetGlobalState();
    appUninstallerStub = {
      removeAppLocally: sinon.stub().resolves('removed'),
      finishRemoval: sinon.stub(),
    };
    bootKeptApps = proxyquire('../../ZelBack/src/services/appLifecycle/bootKeptApps', {
      './appUninstaller': appUninstallerStub,
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../utils/globalState': globalState,
    });
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  // Longer than an announcement takes to reach every node.
  const MARGIN_MS = 15000;

  it('removes an app no announcement has named by the margin before its record lapses, and announces the removal', async () => {
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(60000));

    await clock.tickAsync(60000 - MARGIN_MS - 1);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(1);

    sinon.assert.calledOnceWithExactly(appUninstallerStub.removeAppLocally, 'AppA', null, true, true, true);
    expect(globalState.departingApps.has('AppA'), 'still held once removed').to.equal(false);
  });

  it('holds the app as departing from the moment its record lapses, while its removal cannot finish', async () => {
    let removed;
    appUninstallerStub.removeAppLocally.returns(new Promise((done) => { removed = done; }));
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(60000));

    await clock.tickAsync(60000);

    expect(globalState.departingApps.has('AppA')).to.equal(true);
    removed('removed');
    await clock.tickAsync(0);
    expect(globalState.departingApps.has('AppA')).to.equal(false);
  });

  it('removes an app an announcement names only inside the margin, which would reach some nodes after the record lapsed there', async () => {
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(60000));

    await clock.tickAsync(60000 - MARGIN_MS);
    bootKeptApps.announced(['AppA']);
    await clock.tickAsync(0);

    sinon.assert.calledOnceWithExactly(appUninstallerStub.removeAppLocally, 'AppA', null, true, true, true);
  });

  it('removes an app whose record lapses within the margin of boot keeping it at once', async () => {
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(MARGIN_MS - 1));
    await clock.tickAsync(0);

    sinon.assert.calledOnce(appUninstallerStub.removeAppLocally);
  });

  it('removes nothing once an announcement that names the app has gone out', async () => {
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(60000));

    bootKeptApps.announced(['AppA']);
    await clock.tickAsync(120000);

    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    expect(globalState.departingApps.has('AppA')).to.equal(false);
    expect(globalState.keptApps.has('AppA'), 'still held once announced').to.equal(false);
  });

  it('still removes an app an announcement did not name', async () => {
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(60000));
    bootKeptApps.keep('AppB', Symbol('AppB'), lapsesIn(60000));

    bootKeptApps.announced(['AppB']);
    await clock.tickAsync(60000);

    sinon.assert.calledOnceWithExactly(appUninstallerStub.removeAppLocally, 'AppA', null, true, true, true);
  });

  it('removes nothing once the app\'s hold has ended, though an install of the same name is held', async () => {
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(60000));

    globalState.keptApps.delete('AppA');
    globalState.keptApps.set('AppA', Symbol('AppA'));
    await clock.tickAsync(120000);

    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    expect(globalState.departingApps.has('AppA')).to.equal(false);
  });

  it('keeps an app kept again until its later lapse alone', async () => {
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(60000));
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(90000));

    await clock.tickAsync(60000);
    sinon.assert.notCalled(appUninstallerStub.removeAppLocally);
    await clock.tickAsync(30000);

    sinon.assert.calledOnce(appUninstallerStub.removeAppLocally);
  });

  it('hands a removal that does not finish on to be run until it does', async () => {
    appUninstallerStub.removeAppLocally.resolves('stillInstalled');
    bootKeptApps.keep('AppA', Symbol('AppA'), lapsesIn(60000));

    await clock.tickAsync(60000);

    sinon.assert.calledOnceWithExactly(appUninstallerStub.finishRemoval, 'AppA', true, true);
  });
});
