const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const { localAppsInformation } = require('../utils/appConstants');

// Told after every write that gives an installed app a new specification, so the
// network hears the version this node now holds at once. Not awaited: the write
// can sit in the middle of an update whose components are down.
let onSpecWritten = null;

/**
 * @param {function(string): (void|Promise<void>)} callback called with the app's name
 */
function setOnSpecWritten(callback) {
  onSpecWritten = callback;
}

/**
 * Writes the specification an installed app now has: replaces its row, or sets the fields given.
 * @param {string} appName
 * @param {object} specification the row, or the fields to set
 * @param {{replace?: boolean}} [options] replace the whole row rather than set the fields
 * @returns {Promise<void>}
 */
async function writeInstalledSpec(appName, specification, { replace = false } = {}) {
  const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
  const query = { name: appName };
  if (replace) {
    await dbHelper.replaceOneInDatabase(database, localAppsInformation, query, specification, { upsert: true });
  } else {
    await dbHelper.updateOneInDatabase(database, localAppsInformation, query, { $set: specification }, { upsert: true });
  }
  if (onSpecWritten) {
    Promise.resolve().then(() => onSpecWritten(appName))
      .catch((error) => log.error(`installedSpecRecord - ${appName}'s new specification was not announced: ${error.message}`));
  }
}

module.exports = { setOnSpecWritten, writeInstalledSpec };
