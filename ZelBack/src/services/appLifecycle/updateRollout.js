// Applies an app's update on this node: from the event that changes the specification in force,
// in two halves of the app's holders, so that never every instance is down at once.
//
// Each holder ranks itself among the app's holders by sha256(update hash + address); even ranks
// are half A, odd ranks half B. Slots alternate A, B, A, B from the chain timestamp of the update's
// block, which every node reads the same, each slot SLOT_MS_PER_COMPONENT per component the update
// changes: one switch fits in it. A node pulls the new images as soon as it knows of the update and
// switches in its half's first slot after that. A node that is the app's only holder, and every
// holder of an app with a primary/standby component (only its primary serves), switches as soon
// as it is ready. A change that restarts nothing is written at once.
//
// Slots keep the two halves apart only while both are in their first slots. A switch after them (a
// busy one booked again, a copy that took long to be ready), and a switch that shrinks a volume in
// place for as long as that takes, waits until another holder announces the new version, which a
// holder does once its containers run again; it then switches in its half's next slot. The
// lowest-ranked holder by this node's own location list goes without waiting, a shrink in place
// only once both halves' first slots are over.
//
// What this module holds is derived: from the installed row, the specification in force and the
// location table, again at every event, so a node that restarts or misses one finds it again.
const crypto = require('crypto');
const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const daemonServiceBlockchainRpcs = require('../daemonService/daemonServiceBlockchainRpcs');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const generalService = require('../generalService');
const upnpd = require('../upnpd');
const dockerService = require('../dockerService');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { localAppsInformation, globalAppsInformation, globalAppsLocations } = require('../utils/appConstants');

// An update that is declined, or whose switch leaves the app out of date, is tried again after
// 1, 2, 4 ... blocks, at most this many.
const MAX_RETRY_BLOCKS = 64;
// A slot's length per component the update changes, and what a switch takes of it per component.
const SLOT_MS_PER_COMPONENT = 30000;
const SWITCH_MS_PER_COMPONENT = 20000;

/**
 * How long the last pass of a volume's copy may take inside a switch (shrinkCopies): what a slot
 * leaves beside the switch itself.
 * @returns {number} ms
 */
function lastPassBudgetMs() {
  return SLOT_MS_PER_COMPONENT - SWITCH_MS_PER_COMPONENT;
}

// appName -> { hash, height, state: 'preparing'|'copying'|'ready'|'held'|'asking'|'waiting'|'switching', startsAt,
//   readyAt, half, gap, alone, inPlace, retryAt, attempts, failedSwitches }; times in ms since the
//   epoch, gap in ms.
const updates = new Map();
// appName -> the timer that switches its update in its slot.
const timers = new Map();
// Apps whose evaluation failed, evaluated again at the next block; EVERY_APP when the installed
// apps could not be listed.
const unevaluated = new Set();
const EVERY_APP = Symbol('every app');
// appName -> the evaluation in progress, so one app's evaluations run one after another.
const evaluations = new Map();

function currentHeight() {
  const status = daemonServiceMiscRpcs.isDaemonSynced();
  return status?.data?.height ?? 0;
}

function advancedWorkflows() {
  // eslint-disable-next-line global-require
  return require('./advancedWorkflows');
}

/**
 * This node's place for an update: its half, by its rank among the app's holders, this node
 * included, by sha256(update hash + address), and whether it is the only holder.
 * @param {string} appName
 * @param {string} hash the update's hash
 * @returns {Promise<{half: number, alone: boolean}>}
 */
async function placeOf(appName, hash) {
  const own = fluxNetworkHelper.getKnownLocalSocketAddress();
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const rows = await dbHelper.findInDatabase(database, globalAppsLocations, { name: appName }, { projection: { _id: 0, ip: 1 } });
  const holders = new Set(rows.map((row) => row.ip).filter(Boolean));
  if (own) holders.add(own);
  const key = (address) => crypto.createHash('sha256').update(`${hash}${address}`).digest('hex');
  const ranked = [...holders].sort((a, b) => key(a).localeCompare(key(b)));
  const rank = Math.max(0, ranked.indexOf(own));
  return { half: rank % 2, rank, alone: ranked.length === 1 };
}

/**
 * Whether another holder of the app announces the update's version.
 * @param {string} appName
 * @param {string} hash the update's
 * @returns {Promise<boolean>}
 */
async function anotherHolderUpdated(appName, hash) {
  const own = fluxNetworkHelper.getKnownLocalSocketAddress();
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const rows = await dbHelper.findInDatabase(database, globalAppsLocations, { name: appName, hash }, { projection: { _id: 0, ip: 1 } });
  return rows.some((row) => row.ip && row.ip !== own);
}

/**
 * Whether a booked update may switch now, or has to wait for another holder (see the head of
 * this file).
 * @param {string} appName
 * @param {object} update
 * @param {number} now ms since the epoch
 * @returns {Promise<boolean>}
 */
async function mayGo(appName, update, now) {
  if (update.alone) return true;
  const firstSlotsOver = now >= update.startsAt + 2 * update.gap;
  if (!firstSlotsOver && !update.inPlace) return true;
  const place = await placeOf(appName, update.hash);
  if (place.alone || (place.rank === 0 && firstSlotsOver)) return true;
  return anotherHolderUpdated(appName, update.hash);
}

/**
 * The chain timestamp of a block, in ms.
 * @param {number} height
 * @returns {Promise<number>}
 */
async function blockTimeMs(height) {
  const block = await daemonServiceBlockchainRpcs.getBlock({ params: { hashheight: height, verbosity: 1 } });
  if (block?.status !== 'success' || !Number.isFinite(block.data?.time)) throw new Error(`block ${height} has no time`);
  return block.data.time * 1000;
}

/**
 * When an update may switch: its half's first slot starting at or after `readyAt`, or `readyAt`
 * itself for a node that staggers against nobody.
 * @param {{startsAt: number, half: number, gap: number, gApp: boolean, alone: boolean}} update
 * @param {number} readyAt ms since the epoch
 * @returns {number} ms since the epoch
 */
function switchTime({
  startsAt, half, gap, gApp, alone,
}, readyAt) {
  if (gApp || alone) return readyAt;
  const cycle = 2 * gap;
  const first = startsAt + half * gap;
  if (readyAt <= first) return first;
  const cycles = Math.ceil((readyAt - first) / cycle);
  return first + cycles * cycle;
}

function cancelTimer(appName) {
  clearTimeout(timers.get(appName));
  timers.delete(appName);
}

function forget(appName) {
  cancelTimer(appName);
  updates.delete(appName);
}

/**
 * Books an update's switch at `switchAt` and sets the timer that makes it.
 * @param {string} appName
 * @param {object} update
 */
function book(appName, update) {
  cancelTimer(appName);
  updates.set(appName, update);
  const timer = setTimeout(() => {
    timers.delete(appName);
    // eslint-disable-next-line no-use-before-define
    inSlot(appName, update);
  }, Math.max(0, update.switchAt - Date.now()));
  timer.unref?.();
  timers.set(appName, timer);
}

/**
 * A booked update's time has come: it switches only inside its own slot; a timer that fires
 * past the slot, which is the other half's, books its half's next. Every change to an app's
 * update cancels its timer, so the update booked is the one in hand.
 * @param {string} appName
 * @param {object} update
 */
function inSlot(appName, update) {
  const now = Date.now();
  if (update.gApp || update.alone || now < update.switchAt + update.gap) {
    // eslint-disable-next-line no-use-before-define
    goIfMay(appName, update).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
  } else {
    book(appName, { ...update, switchAt: switchTime(update, now) });
  }
}

/**
 * Switches a booked update now if it may; otherwise holds it until another holder announces the
 * new version, asked again at each block (bookOnceMay).
 * @param {string} appName
 * @param {object} update
 */
async function goIfMay(appName, update) {
  let may;
  try {
    may = await mayGo(appName, update, Date.now());
  } catch (error) {
    log.error(`updateRollout - ${appName}: whether its switch may go cannot be read: ${error.message}`);
    may = false;
  }
  if (updates.get(appName)?.hash !== update.hash) return;
  if (may) {
    // eslint-disable-next-line no-use-before-define
    await switchNow(appName, update);
    return;
  }
  if (!['held', 'asking'].includes(updates.get(appName)?.state)) {
    fluxEventBus.publish('update:held', {
      name: appName, hash: update.hash, inPlace: Boolean(update.inPlace), at: Date.now(),
    });
  }
  updates.set(appName, { ...update, state: 'held' });
}

function retryLater(appName, update, height) {
  const attempts = update.attempts + 1;
  updates.set(appName, {
    ...update, state: 'waiting', attempts, retryAt: height + Math.min(2 ** (attempts - 1), MAX_RETRY_BLOCKS),
  });
}

async function prepare(appName, update) {
  cancelTimer(appName);
  updates.set(appName, { ...update, state: 'preparing' });
  let outcome;
  try {
    // An update is decided against a registry that has the chain's tip, and switched only once
    // the node knows whether it maps its ports through UPnP: the install that brings the app back
    // waits for that, and the app would be down while it did.
    outcome = upnpd.upnpKnown() && await generalService.checkSynced() === true
      ? await advancedWorkflows().applyAppUpdate(appName, { prepareOnly: true })
      : { kind: 'deferred' };
  } catch (error) {
    log.error(`updateRollout - ${appName}: preparing its update failed: ${error.message}`);
    outcome = { kind: 'declined' };
  }
  const height = currentHeight();
  if (updates.get(appName)?.hash !== update.hash) return;
  if (outcome.kind === 'current' || outcome.kind === 'applied') {
    forget(appName);
    fluxEventBus.publish('update:settled', { name: appName, hash: update.hash, kind: outcome.kind });
    return;
  }
  // A volume it shrinks is being copied: prepared again once the copy is ready or gives way.
  if (outcome.kind === 'copying') {
    updates.set(appName, { ...update, state: 'copying' });
    fluxEventBus.publish('update:copying', { name: appName, hash: update.hash });
    return;
  }
  if (outcome.kind === 'ready') {
    let place;
    let startsAt;
    try {
      place = outcome.gApp ? { half: 0, alone: false } : await placeOf(appName, update.hash);
      startsAt = await blockTimeMs(update.height);
    } catch (error) {
      log.error(`updateRollout - ${appName}: its update's slot is unknown: ${error.message}`);
      outcome = { kind: 'deferred' };
    }
    if (updates.get(appName)?.hash !== update.hash) return;
    if (outcome.kind === 'ready') {
      const ready = {
        ...update,
        state: 'ready',
        startsAt,
        readyAt: Date.now(),
        half: place.half,
        alone: place.alone,
        gap: SLOT_MS_PER_COMPONENT * Math.max(1, outcome.changed),
        gApp: outcome.gApp,
        inPlace: Boolean(outcome.inPlace),
        attempts: 0,
      };
      ready.switchAt = switchTime(ready, ready.readyAt);
      book(appName, ready);
      fluxEventBus.publish('update:ready', {
        name: appName,
        hash: update.hash,
        height: update.height,
        startsAt,
        readyAt: ready.readyAt,
        half: ready.half,
        alone: ready.alone,
        gap: ready.gap,
        gApp: ready.gApp,
        inPlace: ready.inPlace,
        switchAt: ready.switchAt,
      });
      return;
    }
  }
  // declined, deferred or busy: asked again, later each time it is declined
  const retry = outcome.kind === 'declined' ? update : { ...update, attempts: 0 };
  retryLater(appName, retry, height);
  fluxEventBus.publish('update:retry', {
    name: appName, hash: update.hash, kind: outcome.kind, retryAt: updates.get(appName).retryAt,
  });
}

/**
 * Whether a switch to an update left the app out of date: installed, and at another hash than the
 * update, which is still the one in force. One that cannot be read counts as out of date: asked
 * again, the update is found applied.
 * @param {string} appName
 * @param {string} hash the update's
 * @returns {Promise<boolean>}
 */
async function leftOutOfDate(appName, hash) {
  try {
    // eslint-disable-next-line no-use-before-define
    const { installed, inForce } = await versionsOf(appName);
    return Boolean(installed) && installed.hash !== hash && inForce?.hash === hash && !globalState.departingApps.has(appName);
  } catch (error) {
    log.error(`updateRollout - ${appName}: whether its update was applied cannot be read: ${error.message}`);
    return true;
  }
}

async function switchNow(appName, update) {
  updates.set(appName, { ...update, state: 'switching' });
  fluxEventBus.publish('update:switching', {
    name: appName, hash: update.hash, height: currentHeight(), at: Date.now(),
  });
  let outcome;
  try {
    outcome = await advancedWorkflows().applyAppUpdate(appName);
  } catch (error) {
    log.error(`updateRollout - ${appName}: its update failed: ${error.message}`);
    outcome = { kind: 'declined' };
  }
  const askAgain = (asked, kind) => {
    const height = currentHeight();
    retryLater(appName, asked, height);
    fluxEventBus.publish('update:retry', {
      name: appName, hash: update.hash, kind, height, retryAt: updates.get(appName).retryAt,
    });
  };
  // What the app is at is read while the update is still held as switching, so an update that
  // comes meanwhile is left to the evaluation below.
  const failed = outcome.kind !== 'busy' && outcome.kind !== 'deferred' && await leftOutOfDate(appName, update.hash);
  if (updates.get(appName)?.hash !== update.hash) return;
  if (failed) {
    // Each switch takes the app's components down, so each that fails waits longer than the last.
    const failedSwitches = (update.failedSwitches ?? 0) + 1;
    log.warn(`updateRollout - ${appName}: its update was not applied (${failedSwitches} in a row)`);
    askAgain({ ...update, failedSwitches, attempts: failedSwitches - 1 }, 'failed');
  } else if (outcome.kind === 'busy' && !update.gApp && !update.alone) {
    book(appName, { ...update, state: 'ready', switchAt: switchTime(update, Date.now() + 1) });
  } else if (outcome.kind === 'busy' || outcome.kind === 'deferred') {
    // It has no slot to wait for: asked again at the next block, as while preparing.
    askAgain({ ...update, attempts: 0 }, outcome.kind);
  } else {
    updates.delete(appName);
  }
  await settleSwitches();
  // An update that came while this one switched.
  // eslint-disable-next-line no-use-before-define
  await evaluate(appName);
}

/**
 * The version of an app this node has installed and the one in force.
 * @param {string} appName
 * @returns {Promise<{installed: ({hash: string}|null), inForce: ({hash: string, height: number}|null)}>}
 */
async function versionsOf(appName) {
  const db = dbHelper.databaseConnection();
  const installed = await dbHelper.findOneInDatabase(db.db(config.database.appslocal.database), localAppsInformation, { name: appName }, { projection: { _id: 0, hash: 1 } });
  const inForce = await dbHelper.findOneInDatabase(db.db(config.database.appsglobal.database), globalAppsInformation, { name: appName }, { projection: { _id: 0, hash: 1, height: 1 } });
  return { installed, inForce };
}

/**
 * Decides what this node owes an installed app's update: nothing, a write, or a switch in its slot.
 * Called whenever the specification in force or the installed record may have changed.
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function evaluateNow(appName) {
  const { installed, inForce } = await versionsOf(appName);
  const held = updates.get(appName);
  const decided = (decision) => fluxEventBus.count('update:evaluate', appName, decision);
  if (!installed || !inForce || installed.hash === inForce.hash || globalState.departingApps.has(appName)) {
    if (held && held.state !== 'switching') forget(appName);
    decided(globalState.departingApps.has(appName) ? 'departing' : 'current');
    return;
  }
  if (held && held.state === 'switching') {
    decided('switching');
    return;
  }
  if (held && held.hash === inForce.hash) {
    decided('inProgress');
    return;
  }
  decided('prepared');
  await prepare(appName, {
    hash: inForce.hash, height: inForce.height, attempts: 0,
  });
}

function evaluate(appName) {
  const running = (evaluations.get(appName) ?? Promise.resolve())
    .then(() => evaluateNow(appName))
    .catch((error) => {
      log.error(`updateRollout - ${appName}: not evaluated, again at the next block: ${error.message}`);
      unevaluated.add(appName);
      fluxEventBus.count('update:evaluate', appName, 'failed');
    });
  evaluations.set(appName, running);
  running.then(() => {
    if (evaluations.get(appName) === running) evaluations.delete(appName);
  });
  return running;
}

/**
 * Evaluates every installed app.
 * @returns {Promise<void>}
 */
async function evaluateAll() {
  let rows;
  try {
    const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
    rows = await dbHelper.findInDatabase(database, localAppsInformation, {}, { projection: { _id: 0, name: 1 } });
  } catch (error) {
    log.error(`updateRollout - the installed apps could not be listed, again at the next block: ${error.message}`);
    unevaluated.add(EVERY_APP);
    return;
  }
  for (const { name } of rows) {
    // eslint-disable-next-line no-await-in-loop
    await evaluate(name);
  }
}

let announce = () => {};

/**
 * What announces this node's apps once a switch is over. Set once at start.
 * @param {function(): (void|Promise<void>)} callback
 */
function setAnnounce(callback) {
  announce = callback;
}

/**
 * Whether every container of an installed app has been started at least once since it was
 * created: a switch is over for the announcement once they have, whether they still run or not.
 * An app no longer installed has nothing to wait for.
 * @param {string} appName
 * @returns {Promise<boolean>}
 */
async function containersStarted(appName) {
  const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
  const row = await dbHelper.findOneInDatabase(database, localAppsInformation, { name: appName }, { projection: { _id: 0 } });
  if (!row) return true;
  // eslint-disable-next-line global-require
  const appQueryService = require('../appQuery/appQueryService');
  const { readable: [app] } = await appQueryService.decryptEnterpriseApps([row], { formatSpecs: false });
  if (!app) throw new Error('its installed specification cannot be decrypted');
  const names = app.version <= 3 ? [dockerService.getAppDockerNameIdentifier(app.name)]
    : app.compose.map((component) => dockerService.getAppDockerNameIdentifier(`${component.name}_${app.name}`));
  const containers = await dockerService.dockerListContainers(true);
  return names.every((name) => containers.some((container) => (container.Names || []).includes(name) && container.State !== 'created'));
}

/**
 * Ends the announcement of the version held before a switch for every app whose switch is over
 * and whose containers have started; that node then announces the new version.
 * @returns {Promise<void>}
 */
async function settleSwitches() {
  let switching;
  try {
    switching = await appsRuntimeState.switchesInProgress();
  } catch (error) {
    log.error(`updateRollout - the updates switching could not be read, again at the next block: ${error.message}`);
    return;
  }
  let settledAny = false;
  for (const [appName] of switching) {
    if (updates.get(appName)?.state === 'switching' || globalState.heldApps.includes(appName)) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      if (await containersStarted(appName)) {
        // eslint-disable-next-line no-await-in-loop
        await appsRuntimeState.setSwitchingFrom(appName, null);
        settledAny = true;
        fluxEventBus.publish('update:switchAnnounced', { name: appName });
      }
    } catch (error) {
      log.error(`updateRollout - ${appName}: whether its switch is over cannot be read, again at the next block: ${error.message}`);
    }
  }
  if (settledAny) await announce();
}

/**
 * A held update that may now go is booked in its half's next slot, so the halves stay apart;
 * one that still may not stays held.
 * @param {string} appName
 * @param {object} update the held update
 * @returns {Promise<void>}
 */
async function bookOnceMay(appName, update) {
  let may;
  try {
    may = await mayGo(appName, update, Date.now());
  } catch (error) {
    log.error(`updateRollout - ${appName}: whether its switch may go cannot be read: ${error.message}`);
    may = false;
  }
  if (updates.get(appName)?.hash !== update.hash || updates.get(appName)?.state !== 'asking') return;
  if (!may) {
    updates.set(appName, { ...update, state: 'held' });
    return;
  }
  book(appName, { ...update, state: 'ready', switchAt: switchTime(update, Date.now()) });
}

/**
 * A copy of a volume an app's update shrinks became ready, or gave way to a shrink in place: the
 * update is prepared again.
 * @param {string} appName
 */
function copySettled(appName) {
  const held = updates.get(appName);
  if (held?.state !== 'copying') return;
  prepare(appName, held).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
}

/**
 * A block processed at the tip: asks again for each update whose retry is due, and evaluates
 * again each app that could not be.
 * @param {number} height
 */
function onBlock(height) {
  settleSwitches().catch((error) => log.error(`updateRollout - ${error.message}`));
  const again = [...unevaluated];
  unevaluated.clear();
  again.forEach((appName) => (appName === EVERY_APP ? evaluateAll() : evaluate(appName)));
  // Each marks its update before its first wait, so a later block never starts it twice.
  for (const [appName, update] of [...updates]) {
    if (update.state === 'waiting' && height >= update.retryAt) {
      prepare(appName, update).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
    } else if (update.state === 'held') {
      updates.set(appName, { ...update, state: 'asking' });
      // eslint-disable-next-line no-use-before-define
      bookOnceMay(appName, update).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
    }
  }
}

module.exports = {
  evaluate,
  evaluateAll,
  onBlock,
  copySettled,
  lastPassBudgetMs,
  setAnnounce,
  settleSwitches,
  switchTime,
  SLOT_MS_PER_COMPONENT,
  // For tests.
  clearForTests: () => {
    [...timers.keys()].forEach(cancelTimer);
    updates.clear();
    unevaluated.clear();
  },
  stateOf: (appName) => updates.get(appName) ?? null,
};
