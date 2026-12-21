// App messages this node took and the local database did not write, held to be written
// again. While any is held the app database is missing what it holds (appMessagesWritten
// closed); once every one is written it is current again, with nothing lost.
//
// A held message is handled again once the database may write it (utils/databaseRetry), in
// the order taken. An app running message stands for its node: a newer one from the same
// node replaces the one held, so the hourly announcements of every node are held at most
// once each. Every other message is held as it is.
//
// The held messages are dropped, and the app database has lost them, when they come to
// more than fluxapps.heldAppMessagesMaxBytes or when the local database's loss is
// confirmed with any held; each listener of onDropped is told, and the app database is
// synced again.

const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const globalState = require('../utils/globalState');
const fluxEventBus = require('../utils/fluxEventBus');
const { Edge } = require('../utils/asyncGate');
const { DatabaseRetry } = require('../utils/databaseRetry');

const MAX_BYTES = config.fluxapps.heldAppMessagesMaxBytes;

// key -> { message, handle, bytes }, in the order taken.
const held = new Map();
let heldBytes = 0;
let writing = null;
const retry = new DatabaseRetry();
const droppedListeners = [];

/**
 * What a message is held under: an app running message under its node, any other under
 * its hash.
 * @param {object} message The signed broadcast.
 * @param {string} hash
 * @returns {string}
 */
function keyOf(message, hash) {
  return message.data?.type === 'fluxapprunning' && message.data.ip ? `apprunning:${message.data.ip}` : hash;
}

function readWritten() {
  if (held.size) globalState.appMessagesWritten.close(`${held.size} app messages held unwritten`);
  else globalState.appMessagesWritten.open('every app message taken is written');
}

/**
 * Drops every held message: the app database has lost them.
 * @param {string} why
 * @returns {void}
 */
function drop(why) {
  const count = held.size;
  held.clear();
  heldBytes = 0;
  retry.cancelAll();
  log.warn(`heldAppMessages - ${count} app messages dropped unwritten: ${why}`);
  fluxEventBus.publish('appMessages:dropped', { count, why });
  droppedListeners.forEach((listener) => {
    try { listener(why); } catch (error) { log.error(error); }
  });
  readWritten();
}

/**
 * Handles every held message again, in the order taken, until the database fails one.
 * @returns {Promise<void>}
 */
async function writeHeld() {
  // eslint-disable-next-line no-restricted-syntax
  for (const [key, entry] of [...held]) {
    try {
      await entry.handle(); // eslint-disable-line no-await-in-loop
    } catch (error) {
      if (dbHelper.isDatabaseError(error)) {
        // eslint-disable-next-line no-use-before-define
        retry.schedule('write', write);
        return;
      }
      log.error(error);
    }
    if (held.get(key) === entry) {
      held.delete(key);
      heldBytes -= entry.bytes;
    }
  }
}

/**
 * Writes the held messages, one pass at a time.
 * @returns {Promise<void>}
 */
function write() {
  if (!writing) {
    writing = writeHeld().finally(() => {
      writing = null;
      readWritten();
    });
  }
  return writing;
}

/**
 * Holds a message the database did not write, to be handled again.
 * @param {object} message The signed broadcast.
 * @param {string} hash The message's hash.
 * @param {function(): Promise<void>} handle Handles it again; rejects with the database's
 *   error when the database does not write it.
 * @returns {void}
 */
function hold(message, hash, handle) {
  const key = keyOf(message, hash);
  const current = held.get(key);
  if (current && (current.message.data?.broadcastedAt ?? 0) > (message.data?.broadcastedAt ?? 0)) return;
  const bytes = Buffer.byteLength(JSON.stringify(message));
  if (current) {
    held.delete(key);
    heldBytes -= current.bytes;
  }
  held.set(key, { message, handle, bytes });
  heldBytes += bytes;
  readWritten();
  if (heldBytes > MAX_BYTES) {
    drop(`more than ${MAX_BYTES} bytes held`);
    return;
  }
  retry.schedule('write', write);
}

/**
 * @param {function(string): void} listener Called with why, when held messages are dropped.
 * @returns {function(): void} Unsubscribes it.
 */
function onDropped(listener) {
  droppedListeners.push(listener);
  return () => {
    const at = droppedListeners.indexOf(listener);
    if (at >= 0) droppedListeners.splice(at, 1);
  };
}

globalState.localDatabase.onEdge((edge) => {
  if (edge === Edge.LOSS_CONFIRMED && held.size) drop('the local database is lost');
});

/**
 * @returns {{count: number, bytes: number}}
 */
function size() {
  return { count: held.size, bytes: heldBytes };
}

module.exports = {
  hold,
  onDropped,
  size,
};
