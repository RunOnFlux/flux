const { expect } = require('chai');
const sinon = require('sinon');
const askedFolders = require('../../ZelBack/src/services/appMonitoring/askedFolders');

describe('the folders a node asks the other holders about', () => {
  let clock;

  beforeEach(() => {
    askedFolders.keepOnly(() => false);
    clock = sinon.useFakeTimers({ now: 5000, toFake: ['Date'] });
  });

  afterEach(() => clock.restore());

  it('names none until one is asked about', () => {
    expect(askedFolders.named()).to.deep.equal({});
  });

  it('names a folder with the time it began asking about it', () => {
    askedFolders.ask('fluxa_app', 'lost');

    expect(askedFolders.named()).to.deep.equal({ fluxa_app: 5000 });
  });

  it('keeps the time it began when the same reason asks again', () => {
    askedFolders.ask('fluxa_app', 'lost');
    clock.tick(700);
    askedFolders.ask('fluxa_app', 'lost');

    expect(askedFolders.named()).to.deep.equal({ fluxa_app: 5000 });
  });

  it('begins again from now when a reason new to the folder asks', () => {
    askedFolders.ask('fluxa_app', 'lost');
    clock.tick(700);
    askedFolders.ask('fluxa_app', 'damaged');

    expect(askedFolders.named()).to.deep.equal({ fluxa_app: 5700 });
  });

  it('goes on naming a folder one reason is taken back for while another stands, from the same time', () => {
    askedFolders.ask('fluxa_app', 'lost');
    clock.tick(700);
    askedFolders.ask('fluxa_app', 'damaged');
    clock.tick(700);

    askedFolders.stopAsking('fluxa_app', 'lost');

    expect(askedFolders.named()).to.deep.equal({ fluxa_app: 5700 });
  });

  it('names a folder no longer once its last reason is taken back, and from a new time when asked again', () => {
    askedFolders.ask('fluxa_app', 'lost');
    askedFolders.stopAsking('fluxa_app', 'lost');
    expect(askedFolders.named()).to.deep.equal({});

    clock.tick(900);
    askedFolders.ask('fluxa_app', 'lost');

    expect(askedFolders.named()).to.deep.equal({ fluxa_app: 5900 });
  });

  it('takes a reason back for a folder that was never asked about', () => {
    askedFolders.stopAsking('fluxa_app', 'lost');

    expect(askedFolders.named()).to.deep.equal({});
  });

  it('drops the folders that are not kept', () => {
    askedFolders.ask('fluxa_app', 'lost');
    askedFolders.ask('fluxb_app', 'lost');

    askedFolders.keepOnly((folderId) => folderId === 'fluxb_app');

    expect(Object.keys(askedFolders.named())).to.deep.equal(['fluxb_app']);
  });
});
