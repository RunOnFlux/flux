const config = require('config');
const dbHelper = require('./dbHelper');
const log = require('../lib/log');

// Every UPnP mapping this node has asked its router for and not seen removed, one
// document per `port/protocol`, in the node's local database, with when it was last
// added and the lease it was asked with (0: permanent). upnpRouter's client
// writes one before it sends the router an add, and deletes it once the router has
// removed the mapping or answered that it holds none of this node's on that port.
// A FluxOS that stops between a map and its removal finds the mapping here at its
// next start. A node maps its own ports at boot before it connects to the
// database: a write made before then waits in memory (unwritten) until the local
// database is prepared (writeWaiting), or a call finds it connected first.
//
// One more document, COMPLETE_ID, says the record covers every mapping this node
// holds on its router: written once a listing of the router's table has removed
// what this node mapped before the record existed. Without it, the start's cleanup
// lists the table as well.
//
// And one, CUTTING_ROUTER_ID, names the router found to cut a port's connections when
// its mapping is added again (routerCuts).

const COMPLETE_ID = 'complete';
const CUTTING_ROUTER_ID = 'cuttingRouter';

// Writes made before the database was connected, by key: the document to write,
// or null for a record ended.
const unwritten = new Map();

// The last add of each mapping this FluxOS made, by key: { at, lease }.
const lastAdds = new Map();

/**
 * The record's collection, or null while the database is not connected.
 * @param {function(object): object} [onClient] places the database on a client
 *   other than the main one
 * @returns {object|null}
 */
function collection(onClient = (database) => database) {
  const db = dbHelper.databaseConnection();
  return db ? onClient(db.db(config.database.local.database)).collection(config.database.local.collections.upnpMappings) : null;
}

/**
 * The collection for the writes a router turn makes (portReconciler.runLane
 * waits on them): on the quick client, so each ends within
 * config.database.quickCallTimeoutMs, and a turn cut off at
 * config.upnp.turnLimitMs still finishes its write before the next turn starts.
 * A write that runs out fails as any failed write does.
 * @returns {object|null}
 */
function turnCollection() {
  return collection(dbHelper.onQuickClient);
}

const keyOf = (port, protocol) => `${port}/${String(protocol).toUpperCase()}`;

/**
 * Writes what waited for the database, oldest first.
 * @param {object} records the collection
 * @returns {Promise<void>}
 */
async function writeUnwritten(records) {
  // eslint-disable-next-line no-restricted-syntax
  for (const [key, document] of unwritten) {
    if (document) {
      // eslint-disable-next-line no-await-in-loop
      await records.updateOne({ _id: key }, { $set: document }, { upsert: true });
    } else {
      // eslint-disable-next-line no-await-in-loop
      await records.deleteOne({ _id: key });
    }
    unwritten.delete(key);
  }
}

/**
 * Writes the record's writes made before the database was connected. A write
 * that fails is logged and waits for the next call that finds the database
 * connected.
 * @returns {Promise<void>}
 */
async function writeWaiting() {
  try {
    const records = turnCollection();
    if (records) await writeUnwritten(records);
  } catch (error) {
    log.error(`upnpMappingRecord - records made before the database was connected not written: ${error.message}`);
  }
}

/**
 * Records a mapping about to be asked for. A write that fails is logged and the
 * map goes ahead: the port matters more than its record.
 * @param {number} port
 * @param {string} protocol
 * @param {string} description
 * @param {number} lease the lease asked for, in seconds; 0 for a permanent mapping
 * @returns {Promise<void>}
 */
async function mapping(port, protocol, description, lease) {
  const key = keyOf(port, protocol);
  const document = {
    port, protocol: String(protocol).toUpperCase(), description, at: new Date(), lease,
  };
  lastAdds.set(key, { at: document.at, lease });
  try {
    const records = turnCollection();
    if (!records) {
      unwritten.set(key, document);
      return;
    }
    await writeUnwritten(records);
    await records.updateOne({ _id: key }, { $set: document }, { upsert: true });
  } catch (error) {
    log.error(`upnpMappingRecord - ${keyOf(port, protocol)} not recorded: ${error.message}`);
  }
}

/**
 * Ends a mapping's record.
 * @param {number} port
 * @param {string} protocol
 * @returns {Promise<void>}
 */
async function removed(port, protocol) {
  const key = keyOf(port, protocol);
  lastAdds.delete(key);
  try {
    const records = turnCollection();
    if (!records) {
      unwritten.set(key, null);
      return;
    }
    await writeUnwritten(records);
    await records.deleteOne({ _id: key });
  } catch (error) {
    log.error(`upnpMappingRecord - ${keyOf(port, protocol)} not cleared: ${error.message}`);
  }
}

/**
 * The last add of a mapping this FluxOS made and has not seen removed.
 * @param {number} port
 * @param {string} protocol
 * @returns {{at: Date, lease: number}|null}
 */
function lastAdd(port, protocol) {
  return lastAdds.get(keyOf(port, protocol)) ?? null;
}

/**
 * Every recorded mapping.
 * @returns {Promise<Array<{port: number, protocol: string, description: string, at: Date, lease: number}>>}
 */
async function all() {
  const records = collection();
  if (!records) return [...unwritten.values()].filter(Boolean);
  await writeUnwritten(records);
  return records.find({ _id: { $nin: [COMPLETE_ID, CUTTING_ROUTER_ID] } }, { projection: { _id: 0 } }).toArray();
}

/**
 * Whether the record covers every mapping this node holds on its router.
 * @returns {Promise<boolean>}
 */
async function complete() {
  const records = collection();
  if (!records) return false;
  return Boolean(await records.findOne({ _id: COMPLETE_ID }));
}

/**
 * Says the record covers every mapping this node holds on its router.
 * @returns {Promise<void>}
 */
async function markComplete() {
  const records = collection();
  if (!records) return;
  await records.updateOne({ _id: COMPLETE_ID }, { $set: { at: new Date() } }, { upsert: true });
}

/**
 * The identity of the router recorded as cutting connections.
 * @returns {Promise<string|null|undefined>} null when none is; undefined while the
 *   database is not connected
 */
async function cuttingRouter() {
  const records = collection();
  if (!records) return undefined;
  return (await records.findOne({ _id: CUTTING_ROUTER_ID }))?.router ?? null;
}

/**
 * Records the router that cuts connections.
 * @param {string|null} router its identity; null for none
 * @returns {Promise<void>}
 */
async function setCuttingRouter(router) {
  const records = collection();
  if (!records) return;
  if (router) await records.updateOne({ _id: CUTTING_ROUTER_ID }, { $set: { router } }, { upsert: true });
  else await records.deleteOne({ _id: CUTTING_ROUTER_ID });
}

module.exports = {
  unwritten,
  lastAdds,
  lastAdd,
  writeWaiting,
  mapping,
  removed,
  all,
  complete,
  markComplete,
  cuttingRouter,
  setCuttingRouter,
};
