// This node's location record of each app it holds lapses at the record's expireAt: the
// network stops counting the app here then, and the node removes it. A node cut off,
// below its peer threshold or unlisted keeps each app exactly as long as the network
// lists it on it, a restart included.
//
// One lapse per app. Armed from this node's own location records at start, and renewed
// by every announcement of this node's that names the app and reaches the network: a
// node announces only when it can be heard (peerNotification), so its records lapse
// when the network's copies do. An app boot keeps is held by its lapse alone.
//
// A lapse runs out LAPSE_MARGIN_MS before the record lapses, so no announcement this
// node makes arrives after it, and nothing renews it from then. It claims its app once
// boot has handed its apps over - an app boot has not decided is boot's, and one
// another removal holds is that removal's - and from its claim the app is departing:
// never started, never announced, and removed.

const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const { AsyncGate } = require('../utils/asyncGate');
const { RemovalOutcome } = require('../utils/removalOutcome');
const { RUNNING_EXPIRY_MS } = require('../utils/appConstants');
const appQueryService = require('../appQuery/appQueryService');
const appPlacements = require('../appManagement/appPlacements');
const appUninstaller = require('./appUninstaller');

const globalAppsLocations = config.database.appsglobal.collections.appsLocations;

/**
 * How long before its record lapses an app's lapse acts: longer than an announcement
 * takes to reach every node, so none that names the app arrives after the record has
 * lapsed there.
 */
const LAPSE_MARGIN_MS = 15000;
// After a failed read of the installed apps, the lapses due are judged again this much later.
const RETRY_MS = 60 * 1000;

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
let retryTimer = null;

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
 * @returns {Promise<void>}
 */
async function actOnClaimed() {
  const names = [...claimed];
  if (!names.length) return;
  let installed;
  let placements;
  try {
    const res = await appQueryService.installedApps();
    if (res.status !== 'success') throw new Error('installed apps unreadable');
    installed = new Set(res.data.map((application) => application.name));
    placements = await appPlacements.placementsOf(names);
  } catch (error) {
    log.error(`ownLocationLapse - the installed apps could not be read, judged again in ${RETRY_MS / 1000} s: ${error.message}`);
    clearTimeout(retryTimer);
    // eslint-disable-next-line no-use-before-define
    retryTimer = setTimeout(act, RETRY_MS);
    return;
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
  if (!lapsed.length) return;
  log.warn(`ownLocationLapse - this node's location records of ${lapsed.join(', ')} lapsed; removing them`);
  fluxEventBus.publish('apps:ownLocationsLapsed', { names: lapsed });
  // One at a time, as every removal runs.
  // eslint-disable-next-line no-restricted-syntax
  for (const name of lapsed) {
    await remove(name); // eslint-disable-line no-await-in-loop
    globalState.departingApps.leave(name);
  }
}

/**
 * Acts on the lapses claimed, one pass at a time.
 * @returns {Promise<void>}
 */
function act() {
  retryTimer = null;
  if (!acting) {
    acting = actOnClaimed().finally(() => {
      acting = null;
      if (claimed.size && !retryTimer) act();
    });
  }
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
 * Boot has handed this node's apps to their lapses: a lapse due acts from now.
 * @returns {void}
 */
function bootDecided() {
  bootHandedOver.open('boot decided its apps');
  claimDue();
}

/**
 * Arms each app's lapse from this node's location records once the node knows its
 * address.
 * @returns {Promise<void>}
 */
async function start() {
  const localSocketAddr = await fluxNetworkHelper.waitForLocalSocketAddress();
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const rows = await dbHelper.findInDatabase(database, globalAppsLocations, { ip: localSocketAddr }, { projection: { _id: 0, name: 1, broadcastedAt: 1, expireAt: 1 } });
  rows.forEach((row) => {
    const broadcastedAt = new Date(row.broadcastedAt).getTime();
    const expireAt = new Date(row.expireAt).getTime();
    if (Number.isFinite(broadcastedAt) && Number.isFinite(expireAt)) set(row.name, broadcastedAt, expireAt);
  });
}

/**
 * Stops every lapse.
 * @returns {void}
 */
function stop() {
  lapses.forEach((lapse) => clearTimeout(lapse.timer));
  lapses.clear();
  claimed.forEach((name) => globalState.departingApps.leave(name));
  claimed.clear();
  due.clear();
  clearTimeout(retryTimer);
  retryTimer = null;
  bootHandedOver.close('stopped');
}

module.exports = {
  LAPSE_MARGIN_MS,
  outlastsMargin,
  announced,
  bootDecided,
  start,
  stop,
};
