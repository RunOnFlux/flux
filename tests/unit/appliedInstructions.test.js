const { expect } = require('chai');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const appliedInstructions = require('../../ZelBack/src/services/appInstructions/appliedInstructions');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const REGISTRATION = 'a'.repeat(64);
const OTHER_REGISTRATION = 'b'.repeat(64);

const records = () => dbHelper.databaseConnection().db(config.database.appslocal.database)
  .collection(config.database.appslocal.collections.appsInstructionsApplied);

describe('applied app instructions', () => {
  after(releaseMongo);

  before(async () => {
    await requireMongo();
    await appliedInstructions.prepareCollection();
  });

  beforeEach(async () => {
    await records().deleteMany({});
  });

  it('answers an empty record for an app this node carried nothing out for', async () => {
    expect(await appliedInstructions.appliedFor('MyApp', REGISTRATION)).to.deep.equal({
      name: 'MyApp', registration: REGISTRATION, app: {}, components: {},
    });
  });

  it('keeps the newest date of each kind, for the whole app and each component', async () => {
    await appliedInstructions.markApplied('MyApp', REGISTRATION, null, 'runState', 1000);
    await appliedInstructions.markApplied('MyApp', REGISTRATION, null, 'restart', 1100);
    await appliedInstructions.markApplied('MyApp', REGISTRATION, 'web', 'bounce', 1200);
    await appliedInstructions.markApplied('MyApp', REGISTRATION, null, 'runState', 900);
    expect(await appliedInstructions.appliedFor('MyApp', REGISTRATION)).to.deep.equal({
      name: 'MyApp', registration: REGISTRATION, app: { runState: 1000, restart: 1100 }, components: { web: { bounce: 1200 } },
    });
  });

  it('starts again for another registration of the app', async () => {
    await appliedInstructions.markApplied('MyApp', REGISTRATION, null, 'reinstall', 5000);
    await appliedInstructions.markApplied('MyApp', OTHER_REGISTRATION, null, 'restart', 100);
    expect(await appliedInstructions.appliedFor('MyApp', OTHER_REGISTRATION)).to.deep.equal({
      name: 'MyApp', registration: OTHER_REGISTRATION, app: { restart: 100 },
    });
    expect((await appliedInstructions.appliedFor('MyApp', REGISTRATION)).app, 'the old registration\'s record is still read').to.deep.equal({});
  });

  it('gives the newest date carried out, whatever its kind and part, and none for an empty record', async () => {
    await appliedInstructions.markApplied('MyApp', REGISTRATION, null, 'runState', 1000);
    await appliedInstructions.markApplied('MyApp', REGISTRATION, 'web', 'redeploy', 3000);
    await appliedInstructions.markApplied('MyApp', REGISTRATION, null, 'restart', 2000);
    expect(appliedInstructions.newestApplied(await appliedInstructions.appliedFor('MyApp', REGISTRATION))).to.equal(3000);
    expect(appliedInstructions.newestApplied(await appliedInstructions.appliedFor('Other', REGISTRATION))).to.equal(null);
  });
});
