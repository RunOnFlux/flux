const chai = require('chai');
const sinon = require('sinon');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const installedSpecRecord = require('../../ZelBack/src/services/appLifecycle/installedSpecRecord');

const { expect } = chai;

describe('installedSpecRecord', () => {
  let replace;
  let update;

  beforeEach(() => {
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: () => ({}) });
    replace = sinon.stub(dbHelper, 'replaceOneInDatabase').resolves();
    update = sinon.stub(dbHelper, 'updateOneInDatabase').resolves();
  });

  afterEach(() => {
    installedSpecRecord.setOnSpecWritten(null);
    sinon.restore();
  });

  it('sets the fields given on the app\'s row', async () => {
    await installedSpecRecord.writeInstalledSpec('app1', { hash: 'h2' });

    sinon.assert.calledOnceWithExactly(update, sinon.match.any, 'zelappsinformation', { name: 'app1' }, { $set: { hash: 'h2' } }, { upsert: true });
    sinon.assert.notCalled(replace);
  });

  it('replaces the app\'s row when asked', async () => {
    await installedSpecRecord.writeInstalledSpec('app1', { name: 'app1', hash: 'h2' }, { replace: true });

    sinon.assert.calledOnceWithExactly(replace, sinon.match.any, 'zelappsinformation', { name: 'app1' }, { name: 'app1', hash: 'h2' }, { upsert: true });
    sinon.assert.notCalled(update);
  });

  it('announces once the row is written, without holding the writer', async () => {
    let finish;
    const announced = sinon.spy(() => new Promise((resolve) => { finish = resolve; }));
    installedSpecRecord.setOnSpecWritten(announced);

    await installedSpecRecord.writeInstalledSpec('app1', { hash: 'h2' });
    await new Promise((resolve) => { setImmediate(resolve); });

    sinon.assert.calledOnceWithExactly(announced, 'app1');
    sinon.assert.callOrder(update, announced);
    finish();
  });

  it('keeps the write when the announcement fails', async () => {
    installedSpecRecord.setOnSpecWritten(() => Promise.reject(new Error('no peers')));

    await installedSpecRecord.writeInstalledSpec('app1', { hash: 'h2' });
    await new Promise((resolve) => { setImmediate(resolve); });

    expect(update.calledOnce).to.equal(true);
  });
});
