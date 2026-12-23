const config = require('config');
const dbHelper = require('../dbHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { localAppsInformation } = require('../utils/appConstants');
const { untilSucceeds } = require('../utils/untilSucceeds');

/**
 * Gives each app installed here without a placement time one, from this node's
 * own location rows, once this node knows the address they are filed under. Run
 * again until it succeeds.
 * @returns {Promise<void>}
 */
async function backfillPlacements() {
  await untilSucceeds('Backfilling placement records', async () => {
    const localSocketAddr = await fluxNetworkHelper.waitForLocalSocketAddress();
    const installed = await dbHelper.findInDatabase(
      dbHelper.databaseConnection().db(config.database.appslocal.database),
      localAppsInformation,
      {},
      { projection: { _id: 0, name: 1 } },
    );
    await appsRuntimeState.backfillPlacements(installed.map((app) => app.name), localSocketAddr);
  });
}

module.exports = { backfillPlacements };
