// The apps boot kept, each until its location record on this node lapses. The
// network stops counting an app here when that record lapses, so an app this node
// has not announced by then is held as departing - never started, never announced -
// and removed. The removal is announced: an announcement whose list was taken before
// the lapse goes out ahead of it and renews the record. An announcement that names
// an app renews its record and ends its wait.

const log = require('../../lib/log');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const { RemovalOutcome } = require('../utils/removalOutcome');
const appUninstaller = require('./appUninstaller');

const lapses = new Map();

/**
 * Removes an app whose location this node no longer holds. The network has dropped
 * the record, so the removal tells it nothing. A removal that does not finish holds
 * the app as departing - never started by the reconciler, never announced as
 * running - and is run again until it does.
 * @param {string} appName
 * @returns {Promise<boolean>} Whether the app is gone now.
 */
async function removeAppBootMayNotStart(appName) {
  const outcome = await appUninstaller.removeAppLocally(appName, null, true, true, false);
  if (outcome === RemovalOutcome.REMOVED || outcome === RemovalOutcome.NOT_INSTALLED) return true;
  appUninstaller.finishRemoval(appName, true, false);
  return false;
}

async function lapse(appName) {
  lapses.delete(appName);
  globalState.departingApps.enter(appName);
  log.warn(`bootKeptApps - ${appName}: its location record lapsed before this node announced it, removing it`);
  fluxEventBus.publish('boot:keptAppLapsed', { name: appName });
  try {
    const outcome = await appUninstaller.removeAppLocally(appName, null, true, true, true);
    if (outcome !== RemovalOutcome.REMOVED && outcome !== RemovalOutcome.NOT_INSTALLED) appUninstaller.finishRemoval(appName, true, true);
  } catch (error) {
    log.error(`bootKeptApps - ${appName} was not removed: ${error.message}`);
  } finally {
    globalState.departingApps.leave(appName);
  }
}

/**
 * Holds an app boot kept until its location record lapses.
 * @param {string} appName
 * @param {number} lapsesAt When the record lapses, epoch ms.
 * @returns {void}
 */
function keep(appName, lapsesAt) {
  clearTimeout(lapses.get(appName));
  lapses.set(appName, setTimeout(() => lapse(appName), Math.max(0, lapsesAt - Date.now())));
}

/**
 * Ends the wait of each app an announcement this node sent named.
 * @param {string[]} appNames
 * @returns {void}
 */
function announced(appNames) {
  appNames.forEach((appName) => {
    clearTimeout(lapses.get(appName));
    lapses.delete(appName);
  });
}

module.exports = {
  keep,
  announced,
  removeAppBootMayNotStart,
};
