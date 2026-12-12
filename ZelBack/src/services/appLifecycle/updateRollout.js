// Applies an app's update on this node: from the event that changes the specification in force,
// in two halves of the app's holders, so that never every instance is down at once.
//
// Each holder ranks itself among the app's holders by sha256(update hash + address); even ranks
// are half A, odd ranks half B. Slots of `gap` blocks alternate A, B, A, B from the update's block,
// gap being the number of components the update changes (a switch takes about 20 s per
// component). A node pulls the new images as soon as it knows of the update and switches in its
// half's first slot after that. An app with a primary/standby component switches at once on every
// holder: only its primary serves. A change that restarts nothing is written at once.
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
const fluxNetworkHelper = require('../fluxNetworkHelper');
const generalService = require('../generalService');
const upnpd = require('../upnpd');
const { localAppsInformation, globalAppsInformation, globalAppsLocations } = require('../utils/appConstants');

// A declined update is tried again after 1, 2, 4 ... blocks, at most this many.
const MAX_RETRY_BLOCKS = 64;

// appName -> { hash, height, state: 'preparing'|'ready'|'waiting'|'switching', readyAt, half, gap,
//   gApp, retryAt, attempts }
const updates = new Map();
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
 * This node's half for an update: its rank among the app's holders, this node included, by
 * sha256(update hash + address).
 * @param {string} appName
 * @param {string} hash the update's hash
 * @returns {Promise<number>} 0 or 1
 */
async function halfOf(appName, hash) {
  const own = fluxNetworkHelper.getKnownLocalSocketAddress();
  const database = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const rows = await dbHelper.findInDatabase(database, globalAppsLocations, { name: appName }, { projection: { _id: 0, ip: 1 } });
  const holders = new Set(rows.map((row) => row.ip).filter(Boolean));
  if (own) holders.add(own);
  const key = (address) => crypto.createHash('sha256').update(`${hash}${address}`).digest('hex');
  const ranked = [...holders].sort((a, b) => key(a).localeCompare(key(b)));
  return Math.max(0, ranked.indexOf(own)) % 2;
}

/**
 * The block an update may switch at: its half's first slot at or after `readyAt`.
 * @param {{height: number, half: number, gap: number, gApp: boolean}} update
 * @param {number} readyAt
 * @returns {number}
 */
function switchHeight({
  height, half, gap, gApp,
}, readyAt) {
  if (gApp) return readyAt;
  const cycle = 2 * gap;
  const first = height + half * gap;
  if (readyAt <= first) return first;
  const cycles = Math.ceil((readyAt - first) / cycle);
  return first + cycles * cycle;
}

function retryLater(appName, update, height) {
  const attempts = update.attempts + 1;
  updates.set(appName, {
    ...update, state: 'waiting', attempts, retryAt: height + Math.min(2 ** (attempts - 1), MAX_RETRY_BLOCKS),
  });
}

async function prepare(appName, update) {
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
    updates.delete(appName);
    fluxEventBus.publish('update:settled', { name: appName, hash: update.hash, kind: outcome.kind });
    return;
  }
  if (outcome.kind === 'ready') {
    const half = outcome.gApp ? 0 : await halfOf(appName, update.hash);
    // The first block it can act at is the next one.
    const ready = {
      ...update, state: 'ready', readyAt: height + 1, half, gap: Math.max(1, outcome.changed), gApp: outcome.gApp, attempts: 0,
    };
    ready.switchAt = switchHeight(ready, ready.readyAt);
    updates.set(appName, ready);
    fluxEventBus.publish('update:ready', {
      name: appName, hash: update.hash, height: update.height, readyAt: ready.readyAt, half, gap: ready.gap, gApp: ready.gApp, switchAt: ready.switchAt,
    });
    return;
  }
  // declined, deferred or busy: asked again, later each time it is declined
  const retry = outcome.kind === 'declined' ? update : { ...update, attempts: 0 };
  retryLater(appName, retry, height);
  fluxEventBus.publish('update:retry', {
    name: appName, hash: update.hash, kind: outcome.kind, retryAt: updates.get(appName).retryAt,
  });
}

async function switchNow(appName, update) {
  updates.set(appName, { ...update, state: 'switching' });
  fluxEventBus.publish('update:switching', { name: appName, hash: update.hash, height: currentHeight() });
  let outcome;
  try {
    outcome = await advancedWorkflows().applyAppUpdate(appName);
  } catch (error) {
    log.error(`updateRollout - ${appName}: its update failed: ${error.message}`);
    outcome = { kind: 'declined' };
  }
  if (updates.get(appName)?.hash !== update.hash) return;
  updates.delete(appName);
  if (outcome.kind === 'busy') {
    // Its slot comes round again; the next event or block finds it still out of date.
    updates.set(appName, { ...update, state: 'ready', switchAt: switchHeight(update, currentHeight() + 1) });
    return;
  }
  // eslint-disable-next-line no-use-before-define
  await evaluate(appName);
}

/**
 * Decides what this node owes an installed app's update: nothing, a write, or a switch in its slot.
 * Called whenever the specification in force or the installed record may have changed.
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function evaluateNow(appName) {
  const db = dbHelper.databaseConnection();
  const installed = await dbHelper.findOneInDatabase(db.db(config.database.appslocal.database), localAppsInformation, { name: appName }, { projection: { _id: 0, hash: 1 } });
  const inForce = await dbHelper.findOneInDatabase(db.db(config.database.appsglobal.database), globalAppsInformation, { name: appName }, { projection: { _id: 0, hash: 1, height: 1 } });
  const held = updates.get(appName);
  const decided = (decision) => fluxEventBus.count('update:evaluate', appName, decision);
  if (!installed || !inForce || installed.hash === inForce.hash || globalState.departingApps.has(appName)) {
    if (held && held.state !== 'switching') updates.delete(appName);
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
    .catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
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
  const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
  const rows = await dbHelper.findInDatabase(database, localAppsInformation, {}, { projection: { _id: 0, name: 1 } });
  for (const { name } of rows) {
    // eslint-disable-next-line no-await-in-loop
    await evaluate(name).catch((error) => log.error(`updateRollout - ${name}: ${error.message}`));
  }
}

/**
 * A block processed at the tip: switches each update whose slot has come, and asks again for each
 * whose retry is due.
 * @param {number} height
 */
function onBlock(height) {
  // Each marks its update before its first wait, so a later block never starts it twice.
  for (const [appName, update] of [...updates]) {
    if (update.state === 'ready' && height >= update.switchAt) {
      // Only inside its own slot: a block past it is the other half's, so it books its half's next.
      if (update.gApp || height < update.switchAt + update.gap) {
        switchNow(appName, update).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
      } else {
        updates.set(appName, { ...update, switchAt: switchHeight(update, height) });
      }
    } else if (update.state === 'waiting' && height >= update.retryAt) {
      prepare(appName, update).catch((error) => log.error(`updateRollout - ${appName}: ${error.message}`));
    }
  }
}

module.exports = {
  evaluate,
  evaluateAll,
  onBlock,
  switchHeight,
  // For tests.
  clearForTests: () => updates.clear(),
  stateOf: (appName) => updates.get(appName) ?? null,
};
