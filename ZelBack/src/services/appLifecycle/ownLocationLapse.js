// This node's location records of the apps it runs, all from its last announcement:
// a node stores its own announcement only when it can be heard (peerNotification), so
// its records lapse when the network's copies do, at broadcastedAt + RUNNING_EXPIRY_MS.
// One timer watches that lapse. It is armed from the records at start, whatever boot is
// still waiting for, and moved by each announcement the node stores. When it runs out the
// network no longer counts those apps here, and the node removes them: a node cut off,
// below its peer threshold or unlisted keeps its apps exactly as long as the network
// lists them on it, a restart included.

const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const { RemovalOutcome } = require('../utils/removalOutcome');
const { RUNNING_EXPIRY_MS } = require('../utils/appConstants');
const appQueryService = require('../appQuery/appQueryService');
const appPlacements = require('../appManagement/appPlacements');
const appUninstaller = require('./appUninstaller');
const { LAPSE_MARGIN_MS } = require('./bootKeptApps');

const globalAppsLocations = config.database.appsglobal.collections.appsLocations;
// After a failed read of the installed apps, the lapse is judged again this much later.
const RETRY_MS = 60 * 1000;

// The announcement the timer is armed from: when it was made, the apps it named, and
// when its records lapse.
let watched = null;
let timer = null;

/**
 * When records lapsing at `expireAt` are as good as lapsed: LAPSE_MARGIN_MS before,
 * so no announcement this node makes arrives after them.
 * @param {number} expireAt Epoch ms.
 * @returns {number} Epoch ms.
 */
function lapsesAt(expireAt) {
  return expireAt - LAPSE_MARGIN_MS;
}

function arm(ms) {
  clearTimeout(timer);
  // eslint-disable-next-line no-use-before-define
  timer = setTimeout(lapse, Math.max(0, ms));
}

/**
 * Removes an app the network no longer lists here. The removal is announced once the
 * node can be heard (appUninstaller), and one that does not finish is run again until
 * it does.
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function remove(appName) {
  globalState.departingApps.enter(appName);
  try {
    const outcome = await appUninstaller.removeAppLocally(appName, null, true, true, true);
    if (outcome !== RemovalOutcome.REMOVED && outcome !== RemovalOutcome.NOT_INSTALLED) appUninstaller.finishRemoval(appName, true, true);
  } catch (error) {
    log.error(`ownLocationLapse - ${appName} was not removed: ${error.message}`);
  } finally {
    globalState.departingApps.leave(appName);
  }
}

async function lapse() {
  timer = null;
  if (!watched) return;
  const { broadcastedAt, names, expireAt } = watched;
  // The wall clock can step back after the timer was armed.
  if (Date.now() < lapsesAt(expireAt)) {
    arm(lapsesAt(expireAt) - Date.now());
    return;
  }
  let installed;
  let placements;
  try {
    const res = await appQueryService.installedApps();
    if (res.status !== 'success') throw new Error('installed apps unreadable');
    installed = new Set(res.data.map((application) => application.name));
    placements = await appPlacements.placementsOf(names);
  } catch (error) {
    log.error(`ownLocationLapse - the installed apps could not be read, judged again in ${RETRY_MS / 1000} s: ${error.message}`);
    arm(RETRY_MS);
    return;
  }
  // A newer announcement moved the watch while the apps were read.
  if (watched.broadcastedAt !== broadcastedAt) return;
  watched = null;
  // An app boot keeps lapses under boot's own hold (bootKeptApps); one departing is
  // already being removed; one this node took after the announcement is another
  // install of that name, which the announcement does not name.
  const takenAfter = (name) => placements.has(name) && new Date(placements.get(name)).getTime() > broadcastedAt;
  const lapsed = names.filter((name) => installed.has(name) && !takenAfter(name)
    && !globalState.keptApps.has(name) && !globalState.departingApps.has(name));
  if (!lapsed.length) return;
  log.warn(`ownLocationLapse - this node's location records of ${lapsed.join(', ')} lapsed with its announcement of ${new Date(broadcastedAt).toISOString()}; removing them`);
  fluxEventBus.publish('apps:ownLocationsLapsed', { names: lapsed, broadcastedAt });
  // One at a time, as every removal runs.
  // eslint-disable-next-line no-restricted-syntax
  for (const name of lapsed) await remove(name); // eslint-disable-line no-await-in-loop
}

/**
 * Watches the lapse of an announcement this node stored, unless it already watches a
 * newer one.
 * @param {number} broadcastedAt When the announcement was made, epoch ms.
 * @param {string[]} names The apps it named.
 * @param {number} [expireAt] When its records lapse, epoch ms: a record's whole life
 *   after it, unless a shutdown the network heard shortened them.
 * @returns {void}
 */
function watch(broadcastedAt, names, expireAt = broadcastedAt + RUNNING_EXPIRY_MS) {
  if (watched && broadcastedAt <= watched.broadcastedAt) return;
  watched = { broadcastedAt, names, expireAt };
  arm(lapsesAt(expireAt) - Date.now());
}

/**
 * Arms the watch from this node's location records once the node knows its address:
 * its newest announcement, and the apps that named. Boot may still be waiting for
 * peers to decide its apps; an app it removes meanwhile is departing, and skipped.
 * @returns {Promise<void>}
 */
async function start() {
  const localSocketAddr = await fluxNetworkHelper.waitForLocalSocketAddress();
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const rows = await dbHelper.findInDatabase(database, globalAppsLocations, { ip: localSocketAddr }, { projection: { _id: 0, name: 1, broadcastedAt: 1, expireAt: 1 } });
  const times = rows.map((row) => new Date(row.broadcastedAt).getTime()).filter(Number.isFinite);
  if (!times.length) return;
  const newest = Math.max(...times);
  const named = rows.filter((row) => new Date(row.broadcastedAt).getTime() === newest);
  const expiries = named.map((row) => new Date(row.expireAt).getTime()).filter(Number.isFinite);
  watch(newest, named.map((row) => row.name), expiries.length ? Math.min(...expiries) : undefined);
}

/**
 * Stops the watch.
 * @returns {void}
 */
function stop() {
  clearTimeout(timer);
  timer = null;
  watched = null;
}

module.exports = {
  start,
  stop,
  watch,
};
