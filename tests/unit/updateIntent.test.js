const { expect } = require('chai');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

describe('what a node tells its peers it is doing for an app\'s update', () => {
  before(requireMongo);
  after(releaseMongo);

  let collection;

  beforeEach(async () => {
    await dbHelper.initiateDB();
    collection = dbHelper.databaseConnection().db(config.database.appslocal.database)
      .collection(config.database.appslocal.collections.appsRuntimeState);
    await collection.deleteMany({ identifier: { $regex: '^switch:intentapp' } });
  });

  afterEach(async () => {
    await collection.deleteMany({ identifier: { $regex: '^switch:intentapp' } });
  });

  it('is nothing, and not down, for an app it has recorded nothing for', async () => {
    expect(await appsRuntimeState.updateIntent('intentapp1')).to.deep.equal({ doing: null, down: false });
  });

  it('is what it recorded, and down once its switch has begun', async () => {
    await appsRuntimeState.setUpdateIntent('intentapp1', 'shrinking');
    expect(await appsRuntimeState.updateIntent('intentapp1')).to.deep.equal({ doing: 'shrinking', down: false });

    await appsRuntimeState.setSwitchingFrom('intentapp1', 'oldhash');
    expect(await appsRuntimeState.updateIntent('intentapp1')).to.deep.equal({ doing: 'shrinking', down: true });

    await appsRuntimeState.setSwitchingFrom('intentapp1', null);
    await appsRuntimeState.setUpdateIntent('intentapp1', null);
    expect(await appsRuntimeState.updateIntent('intentapp1')).to.deep.equal({ doing: null, down: false });
  });

  it('at start, clears what was recorded for a switch that never began, and keeps one that is under way', async () => {
    await appsRuntimeState.setUpdateIntent('intentapp1', 'switching');
    await appsRuntimeState.setUpdateIntent('intentapp2', 'shrinking');
    await appsRuntimeState.setSwitchingFrom('intentapp2', 'oldhash');

    await appsRuntimeState.clearIntentsNotSwitching();

    expect(await appsRuntimeState.updateIntent('intentapp1')).to.deep.equal({ doing: null, down: false });
    expect(await appsRuntimeState.updateIntent('intentapp2')).to.deep.equal({ doing: 'shrinking', down: true });
  });
});
