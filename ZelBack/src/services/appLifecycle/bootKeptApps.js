// The apps boot kept, each until LAPSE_MARGIN_MS before its location record on this
// node lapses. The network stops counting an app here when that record lapses, and
// an announcement takes time to reach every node, so an app this node has not
// announced by the margin is held as departing - never started, never announced -
// and removed. The removal is announced: an announcement whose list was taken before
// the hold ended goes out ahead of it. An announcement that names an app renews its
// record and ends its hold (globalState.keptApps), as does the app's uninstall; a
// lapse acts only on the hold it was set for.

const log = require('../../lib/log');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const { RemovalOutcome } = require('../utils/removalOutcome');
const appUninstaller = require('./appUninstaller');

/**
 * How long before its record lapses a kept app stops being announced: longer than an
 * announcement takes to reach every node, so none that names the app arrives after
 * the record has lapsed there.
 */
const LAPSE_MARGIN_MS = 15000;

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

async function lapse(appName, hold) {
  if (globalState.keptApps.get(appName) !== hold) return;
  globalState.keptApps.delete(appName);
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
 * Whether a location record lapsing at `lapsesAt` leaves time to announce its app:
 * one that lapses within LAPSE_MARGIN_MS is as good as lapsed.
 * @param {number} lapsesAt Epoch ms; 0 for no unexpired record.
 * @returns {boolean}
 */
function outlastsMargin(lapsesAt) {
  return lapsesAt - LAPSE_MARGIN_MS > Date.now();
}

/**
 * Holds an app boot kept until LAPSE_MARGIN_MS before its location record lapses.
 * @param {string} appName
 * @param {symbol} hold The hold boot decided the app under.
 * @param {number} lapsesAt When the record lapses, epoch ms.
 * @returns {void}
 */
function keep(appName, hold, lapsesAt) {
  globalState.keptApps.set(appName, hold);
  setTimeout(() => lapse(appName, hold), Math.max(0, lapsesAt - LAPSE_MARGIN_MS - Date.now()));
}

/**
 * Ends the hold of each app an announcement this node sent named.
 * @param {string[]} appNames
 * @returns {void}
 */
function announced(appNames) {
  appNames.forEach((appName) => globalState.keptApps.delete(appName));
}

module.exports = {
  LAPSE_MARGIN_MS,
  outlastsMargin,
  keep,
  announced,
  removeAppBootMayNotStart,
};
