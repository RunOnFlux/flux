process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const messageVerifier = require('../../ZelBack/src/services/appMessaging/messageVerifier');
const { globalAppsMessages } = require('../../ZelBack/src/services/utils/appConstants');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

describe('getNewestAppSpecifications', () => {
  let database;
  const message = (name, owner, height, hash = `${name}-${height}`) => ({
    hash, height, timestamp: height * 1000, type: 'fluxappupdate', appSpecifications: { name, owner, version: 8 },
  });

  before(requireMongo);
  after(releaseMongo);

  beforeEach(async () => {
    database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    await database.collection(globalAppsMessages).drop().catch(() => {});
    await dbHelper.insertManyToDatabase(database, globalAppsMessages, [
      message('app1', 'ownerA', 10),
      message('app1', 'ownerA', 20),
      message('app2', 'ownerA', 15),
      message('app3', 'ownerB', 30),
    ]);
  });

  afterEach(() => {
    sinon.restore();
  });

  const answer = async (params) => {
    const res = { json: sinon.spy() };
    await messageVerifier.getNewestAppSpecifications({ params }, res);
    return res.json.firstCall.args[0];
  };

  it('answers the newest message of each app an owner has registered, and nothing of another owner\'s', async () => {
    expect(await answer({ owner: 'ownerA' })).to.deep.equal({
      status: 'success',
      data: [
        { hash: 'app1-20', height: 20, appSpecifications: { name: 'app1', owner: 'ownerA', version: 8 } },
        { hash: 'app2-15', height: 15, appSpecifications: { name: 'app2', owner: 'ownerA', version: 8 } },
      ],
    });
  });

  it('answers the newest message of one app', async () => {
    expect((await answer({ appname: 'app1' })).data).to.deep.equal([
      { hash: 'app1-20', height: 20, appSpecifications: { name: 'app1', owner: 'ownerA', version: 8 } },
    ]);
  });

  it('answers nothing for an owner or an app with no message', async () => {
    expect((await answer({ owner: 'nobody' })).data).to.deep.equal([]);
    expect((await answer({ appname: 'none' })).data).to.deep.equal([]);
  });

  it('answers an error when the database cannot be read', async () => {
    sinon.stub(dbHelper, 'aggregateInDatabase').rejects(new Error('database gone'));
    expect(await answer({ owner: 'ownerA' })).to.include({ status: 'error' });
  });
});
