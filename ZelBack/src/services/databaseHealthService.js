/**
 * Opens and closes this node's `localDatabase` gate (globalState), and holds the
 * node back from new placements while its database is timing out FluxOS's calls.
 *
 * LOCAL DATABASE. Closed from FluxOS's start until the database first answers, and
 * again on the first call it does not answer: a round trip that ran out, a
 * connection it dropped, a pooled connection not had, a heartbeat it failed.
 * Opened on the first data command it answers (the clients' command events): a
 * database that answers a ping but holds every read does not answer FluxOS's calls. Closed
 * for the absence grace (ABSENCE_GRACE_MS), it confirms its loss; what that stops,
 * and what reopening restarts, subscribe to the gate. While it is closed the node
 * calls the database every block (its explorer, and the fitness check fluxbench
 * asks for), so it opens within a block of the database answering.
 *
 * WHAT COUNTS. A round trip that ran out: a pooled connection closed by its own
 * socket timeout, or a wait for a pooled connection that ran out. Both are read
 * from the clients' pool events, which the driver emits for every call whatever
 * code made it. A read is retried once, so one stuck read is two round trips.
 *
 * WHAT DOES NOT. A connection closed because the server went away. The driver
 * clears the pool first, and every connection created before the clear then
 * closes with the same reason as a timeout. Connection ids only increase, so
 * the newest id at the last clear separates the two.
 *
 * The hold stops new installs and nothing else. Heavy load also makes calls
 * time out, so the apps the node already runs are left alone.
 */

const config = require('config');
const log = require('../lib/log');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const globalState = require('./utils/globalState');
const { ABSENCE_GRACE_MS } = require('./utils/appConstants');

const OWNER = fluxNetworkHelper.PlacementHoldOwner.DATABASE_SUSPECT;
const SUSPECT_ROUND_TRIPS = config.database.suspectRoundTrips;
const SUSPECT_WINDOW_MS = config.database.suspectWindowMs;
// The commands that read or write FluxOS's data: one of these answered opens
// localDatabase.
const DATA_COMMANDS = new Set([
  'find', 'aggregate', 'getMore', 'count', 'distinct',
  'insert', 'update', 'delete', 'findAndModify',
]);

/**
 * The database did not answer: closes `localDatabase`.
 * @param {string} what Why.
 */
function noteNotAnswering(what) {
  if (!globalState.localDatabase.ready) return;
  log.warn(`databaseHealth - database lost (${what}); its apps are stopped unless it answers within ${ABSENCE_GRACE_MS / 1000} s`);
  globalState.localDatabase.close(what);
}

/**
 * The database answered a command: opens `localDatabase` when it was a data command.
 * @param {{commandName: string}} event The client's commandSucceeded event.
 */
function noteAnswered({ commandName }) {
  if (!DATA_COMMANDS.has(commandName)) return;
  if (globalState.localDatabase.ready) return;
  log.info('databaseHealth - the database answers');
  globalState.localDatabase.open('the database answered');
}

/**
 * Gives `localDatabase` its grace, from FluxOS's start: a database that never
 * answers has its loss confirmed ABSENCE_GRACE_MS after it.
 * @returns {void}
 */
function startLossWatch() {
  globalState.localDatabase.setGrace(ABSENCE_GRACE_MS);
}

/**
 * When each recent round trip ran out, newest last, never more than
 * SUSPECT_ROUND_TRIPS of them: the only question asked of it is whether that
 * many fall inside the window.
 * @type {number[]}
 */
let timedOut = [];
/** Set while the hold stands; it releases the hold when it fires. */
let releaseTimer = null;

function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/** Every round trip it counted is a full window old by now, so none is left to count. */
function release() {
  releaseTimer = null;
  fluxNetworkHelper.clearPlacementHold(OWNER);
}

/**
 * Count one round trip that ran out. The hold is set when SUSPECT_ROUND_TRIPS
 * fall within SUSPECT_WINDOW_MS, and released SUSPECT_WINDOW_MS after the last.
 * @param {string} what Which client, and how it ran out.
 */
function recordTimeout(what) {
  const now = monotonicMs();
  timedOut = [...timedOut, now].filter((at) => now - at < SUSPECT_WINDOW_MS).slice(-SUSPECT_ROUND_TRIPS);
  log.warn(`databaseHealth - a database round trip ran out (${what})`);
  const held = releaseTimer !== null;
  if (!held && timedOut.length < SUSPECT_ROUND_TRIPS) return;
  if (!held) {
    fluxNetworkHelper.setPlacementHold(
      OWNER,
      `Database calls are timing out: ${SUSPECT_ROUND_TRIPS} round trips ran out within ${SUSPECT_WINDOW_MS / 60000} minutes`,
    );
  }
  clearTimeout(releaseTimer);
  releaseTimer = setTimeout(release, SUSPECT_WINDOW_MS);
}

/** The pool events of one client, and which of its closes were timeouts. */
class PoolTimeouts {
  /**
   * @param {string} name Names the client in the log.
   */
  constructor(name) {
    this.name = name;
    this.newestCreated = 0;
    this.newestBeforeClear = 0;
  }

  onCreated(event) {
    this.newestCreated = Math.max(this.newestCreated, event.connectionId);
  }

  onCleared() {
    this.newestBeforeClear = this.newestCreated;
  }

  onClosed(event) {
    if (event.reason !== 'error') return;
    noteNotAnswering(`${this.name} client, connection ${event.connectionId} closed by an error`);
    if (event.connectionId <= this.newestBeforeClear) return;
    recordTimeout(`${this.name} client, connection ${event.connectionId} timed out`);
  }

  onCheckOutFailed(event) {
    if (event.reason !== 'timeout' && event.reason !== 'connectionError') return;
    noteNotAnswering(`${this.name} client, no pooled connection (${event.reason})`);
    if (event.reason !== 'timeout') return;
    recordTimeout(`${this.name} client, no pooled connection within the timeout`);
  }
}

/**
 * Count the round trips that run out on this client.
 * @param {import('mongodb').MongoClient|null} client
 * @param {string} name Names the client in the log.
 */
function watch(client, name) {
  if (!client) return;
  const pool = new PoolTimeouts(name);
  client.on('connectionCreated', pool.onCreated.bind(pool));
  client.on('connectionPoolCleared', pool.onCleared.bind(pool));
  client.on('connectionClosed', pool.onClosed.bind(pool));
  client.on('connectionCheckOutFailed', pool.onCheckOutFailed.bind(pool));
  client.on('serverHeartbeatFailed', () => noteNotAnswering(`${name} client, heartbeat failed`));
  client.on('commandSucceeded', noteAnswered);
}

/**
 * @returns {boolean} True while the database holds the node back.
 */
function isSuspect() {
  return releaseTimer !== null;
}

/** Forget every count and release the hold. */
function stop() {
  clearTimeout(releaseTimer);
  timedOut = [];
  release();
}

module.exports = {
  watch,
  isSuspect,
  stop,
  startLossWatch,
};
