// This node's location record of each app it holds lapses at the record's expireAt: the
// network stops counting the app here then, and the node removes it. A node cut off,
// below its peer threshold or unlisted keeps each app exactly as long as the network
// lists it on it, a restart included.
//
// One lapse per app. Armed from this node's own location records once the local
// database answers, and renewed
// by every announcement of this node's that names the app and reaches the network: a
// node announces only when it can be heard (peerNotification), so its records lapse
// when the network's copies do. An app boot keeps is held by its lapse alone.
//
// A lapse runs out LAPSE_MARGIN_MS before the record lapses, so no announcement this
// node makes arrives after it, and nothing renews it from then. It claims its app once
// boot has handed its apps over - an app boot has not decided is boot's, and one
// another removal holds is that removal's - and from its claim the app is departing:
// never started, never announced, and removed.
//
// A read of the local database that fails - this node's records, or its installed apps
// when it acts - is made again once the database may answer it (utils/databaseRetry).

const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const { AsyncGate } = require('../utils/asyncGate');
const { DatabaseRetry, RETRY_MS: READ_RETRY_MS } = require('../utils/databaseRetry');
const { RemovalOutcome } = require('../utils/removalOutcome');
const { RUNNING_EXPIRY_MS, LAPSE_MARGIN_MS } = require('../utils/appConstants');
const appQueryService = require('../appQuery/appQueryService');
const appPlacements = require('../appManagement/appPlacements');
const appUninstaller = require('./appUninstaller');

const globalAppsLocations = config.database.appsglobal.collections.appsLocations;

// Open once boot has handed this node's apps to their lapses.
const bootHandedOver = new AsyncGate('bootHandedOver');

// App name -> { broadcastedAt, expireAt, timer }: the record each app's lapse is
// armed from.
const lapses = new Map();
// Apps whose lapse has run out and that it has not yet claimed.
const due = new Set();
// Apps whose lapse has claimed them, each held as departing until it has acted.
const claimed = new Set();
let acting = null;
// Each failed read waiting to be made again.
const retries = new DatabaseRetry();

/**
 * Whether a location record lapsing at `expireAt` leaves time to announce its app.
 * @param {number} expireAt Epoch ms; 0 for no unexpired record.
 * @returns {boolean}
 */
function outlastsMargin(expireAt) {
  return expireAt - LAPSE_MARGIN_MS > Date.now();
}

/**
 * Removes an app the network no longer lists here. The removal is announced once the
 * node can be heard (appUninstaller), and one that does not finish is run again until
 * it does.
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function remove(appName) {
  try {
    const outcome = await appUninstaller.removeAppLocally(appName, null, true, true, true);
    if (outcome !== RemovalOutcome.REMOVED && outcome !== RemovalOutcome.NOT_INSTALLED) appUninstaller.finishRemoval(appName, true, true);
  } catch (error) {
    log.error(`ownLocationLapse - ${appName} was not removed: ${error.message}`);
  }
}

/**
 * Removes every app whose lapse is due and still stands: installed, and not taken again
 * here after the record its lapse was armed from (another install of that name). Each
 * app acted on stops being held as departing once its removal ends.
 * @returns {Promise<boolean>} Whether the installed apps were read; unread, every app
 *   stays claimed.
 */
async function actOnClaimed() {
  const names = [...claimed];
  if (!names.length) return true;
  let installed;
  let placements;
  try {
    const res = await appQueryService.installedApps();
    if (res.status !== 'success') throw new Error('installed apps unreadable');
    installed = new Set(res.data.map((application) => application.name));
    placements = await appPlacements.placementsOf(names);
  } catch (error) {
    log.error(`ownLocationLapse - the installed apps could not be read, read again: ${error.message}`);
    return false;
  }
  const lapsed = [];
  names.forEach((name) => {
    const lapse = lapses.get(name);
    claimed.delete(name);
    lapses.delete(name);
    const takenAfter = placements.has(name) && new Date(placements.get(name)).getTime() > lapse.broadcastedAt;
    if (installed.has(name) && !takenAfter) lapsed.push(name);
    else globalState.departingApps.leave(name);
  });
  if (!lapsed.length) return true;
  log.warn(`ownLocationLapse - this node's location records of ${lapsed.join(', ')} lapsed; removing them`);
  fluxEventBus.publish('apps:ownLocationsLapsed', { names: lapsed });
  // One at a time, as every removal runs.
  // eslint-disable-next-line no-restricted-syntax
  for (const name of lapsed) {
    await remove(name); // eslint-disable-line no-await-in-loop
    globalState.departingApps.leave(name);
  }
  return true;
}

/**
 * Acts on the lapses claimed, one pass at a time.
 * @returns {Promise<void>}
 */
function act() {
  if (acting) return acting;
  retries.cancel('installedApps');
  acting = actOnClaimed().catch(() => false).then((read) => {
    acting = null;
    if (!read) retries.schedule('installedApps', act);
    else if (claimed.size) act();
  });
  return acting;
}

/**
 * Claims every app whose lapse is due, once boot has handed its apps over, and acts.
 * @returns {void}
 */
function claimDue() {
  if (!bootHandedOver.ready) return;
  due.forEach((name) => {
    due.delete(name);
    if (globalState.departingApps.has(name)) {
      lapses.delete(name);
      return;
    }
    globalState.departingApps.enter(name);
    claimed.add(name);
  });
  if (claimed.size) act();
}

function arm(appName, lapse) {
  // eslint-disable-next-line no-param-reassign
  lapse.timer = setTimeout(() => {
    // eslint-disable-next-line no-param-reassign
    lapse.timer = null;
    if (lapses.get(appName) !== lapse) return;
    // The wall clock can step back after the lapse was armed.
    if (outlastsMargin(lapse.expireAt)) {
      arm(appName, lapse);
      return;
    }
    due.add(appName);
    claimDue();
  }, Math.max(0, lapse.expireAt - LAPSE_MARGIN_MS - Date.now()));
}

/**
 * Arms an app's lapse from a record of it, unless one from a newer record is armed or
 * its lapse has run out.
 * @param {string} appName
 * @param {number} broadcastedAt When the announcement the record is of was made, epoch ms.
 * @param {number} expireAt When the record lapses, epoch ms.
 * @returns {void}
 */
function set(appName, broadcastedAt, expireAt) {
  const current = lapses.get(appName);
  if (due.has(appName) || claimed.has(appName) || (current && broadcastedAt <= current.broadcastedAt)) return;
  if (current) clearTimeout(current.timer);
  const lapse = { broadcastedAt, expireAt, timer: null };
  lapses.set(appName, lapse);
  arm(appName, lapse);
}

/**
 * Renews the lapse of each app an announcement of this node's that reached the
 * network named.
 * @param {number} broadcastedAt When the announcement was made, epoch ms.
 * @param {string[]} names The apps it named.
 * @returns {void}
 */
function announced(broadcastedAt, names) {
  names.forEach((name) => set(name, broadcastedAt, broadcastedAt + RUNNING_EXPIRY_MS));
}

/**
 * Boot has handed this node's apps to their lapses - it has decided them, or is
 * waiting for peers with none - and a lapse due acts from now.
 * @returns {void}
 */
function bootDecided() {
  bootHandedOver.open('boot decided its apps');
  claimDue();
}

/**
 * Arms each app's lapse from this node's location records at `localSocketAddr`.
 * @param {string} localSocketAddr
 * @returns {Promise<void>}
 */
async function armFromRecords(localSocketAddr) {
  let rows;
  try {
    const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
    rows = await dbHelper.findInDatabase(database, globalAppsLocations, { ip: localSocketAddr }, { projection: { _id: 0, name: 1, broadcastedAt: 1, expireAt: 1 } });
  } catch (error) {
    log.error(`ownLocationLapse - this node's location records could not be read, read again: ${error.message}`);
    retries.schedule('records', () => { armFromRecords(localSocketAddr); });
    return;
  }
  rows.forEach((row) => {
    const broadcastedAt = new Date(row.broadcastedAt).getTime();
    const expireAt = new Date(row.expireAt).getTime();
    if (Number.isFinite(broadcastedAt) && Number.isFinite(expireAt)) set(row.name, broadcastedAt, expireAt);
  });
}

/**
 * Arms each app's lapse from this node's location records once the node knows its
 * address and the local database answers.
 * @returns {Promise<void>}
 */
async function start() {
  const localSocketAddr = await fluxNetworkHelper.waitForLocalSocketAddress();
  await globalState.localDatabase.wait();
  await armFromRecords(localSocketAddr);
}

/**
 * Stops every lapse.
 * @returns {void}
 */
function stop() {
  retries.cancelAll();
  lapses.forEach((lapse) => clearTimeout(lapse.timer));
  lapses.clear();
  claimed.forEach((name) => globalState.departingApps.leave(name));
  claimed.clear();
  due.clear();
  bootHandedOver.close('stopped');
}

module.exports = {
  LAPSE_MARGIN_MS,
  READ_RETRY_MS,
  outlastsMargin,
  announced,
  bootDecided,
  start,
  stop,
};
