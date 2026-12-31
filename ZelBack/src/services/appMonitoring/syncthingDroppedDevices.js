const config = require('config');
const dbHelper = require('../dbHelper');
const log = require('../../lib/log');

// Each device this node took out of an app folder and has not added back, one
// document per folder and device, in the node's local database. Before v2.1.2
// syncthing keeps the index sequence it reached for a device dropped from a folder,
// so a device added back to that folder needs a reconnect
// (syncthingFolderWrites.reconnectAddedDevices); a device added to a folder for the
// first time does not. Syncthing keeps that sequence across a FluxOS restart, and
// so does this record.
//
// A device taken out so that the folder's own index could be read alone
// (syncthingFolderWrites.comeBackOnOwnIndexNow) is recorded as such: its list of
// the folder is one this node may still need, and before v2.1.2 no reconnect brings
// the dropped records back, so it is added back only to a folder put anew.
//
// Every call is made inside the folder's write lock, so each is made on the
// quick client and ends within config.database.quickCallTimeoutMs; one that
// does not fails as any failed call does.

function collection() {
  const db = dbHelper.databaseConnection();
  if (!db) throw new Error('the local database is not connected');
  return dbHelper.onQuickClient(db.db(config.database.local.database)).collection(config.database.local.collections.syncthingDroppedDevices);
}

const keyOf = (folder, device) => `${folder}|${device}`;

/**
 * Records devices about to be taken out of folders. A write that fails is logged
 * and the folder write goes ahead. A device recorded as taken out for an index read
 * stays so until its record ends.
 * @param {Array<{folder: string, device: string}>} pairs
 * @returns {Promise<void>}
 */
async function dropped(pairs) {
  if (!pairs.length) return;
  try {
    const records = collection();
    await Promise.all(pairs.map(({ folder, device }) => records.updateOne(
      { _id: keyOf(folder, device) },
      { $set: { folder, device, at: new Date() } },
      { upsert: true },
    )));
  } catch (error) {
    log.error(`syncthingDroppedDevices - ${pairs.map(({ folder, device }) => keyOf(folder, device)).join(', ')} not recorded: ${error.message}`);
  }
}

/**
 * Of the devices a write added to existing folders, those this node had taken out
 * of them. A record that cannot be read answers every device it was asked about:
 * a reconnect it did not need costs a moment, a missed one stalls the folder.
 * @param {Map<string, string[]>} added device id -> folder ids
 * @returns {Promise<Map<string, string[]>>} device id -> folder ids
 */
async function addedBack(added) {
  if (!added.size) return new Map();
  const keys = [...added].flatMap(([device, folders]) => folders.map((folder) => keyOf(folder, device)));
  let recorded;
  try {
    recorded = new Set((await collection().find({ _id: { $in: keys } }, { projection: { _id: 1 } }).toArray()).map(({ _id }) => _id));
  } catch (error) {
    log.error(`syncthingDroppedDevices - cannot read which devices were taken out of their folders, so each one added is treated as added back: ${error.message}`);
    return added;
  }
  const back = new Map();
  added.forEach((folders, device) => {
    const returning = folders.filter((folder) => recorded.has(keyOf(folder, device)));
    if (returning.length) back.set(device, returning);
  });
  return back;
}

/**
 * Records devices about to be taken out of folders so that each folder's own index
 * can be read alone. A write that fails fails the call, and the caller leaves the
 * folder as it is: unrecorded, the device would be added back by a patch.
 * @param {Array<{folder: string, device: string}>} pairs
 * @returns {Promise<void>}
 */
async function takenOutForIndexRead(pairs) {
  if (!pairs.length) return;
  const records = collection();
  await Promise.all(pairs.map(({ folder, device }) => records.updateOne(
    { _id: keyOf(folder, device) },
    {
      $set: {
        folder, device, at: new Date(), forIndexRead: true,
      },
    },
    { upsert: true },
  )));
}

/**
 * Of the folders a write adds devices to, those it adds a device back to that was
 * taken out for an index read. A record that cannot be read fails the call: the
 * caller's write waits, since a patch that should have been a folder put anew loses
 * that device's list for good on a release that does not hear it again.
 * @param {Map<string, string[]>} added device id -> folder ids
 * @returns {Promise<Set<string>>} folder ids
 */
async function addedBackAfterIndexRead(added) {
  if (!added.size) return new Set();
  const keys = [...added].flatMap(([device, folders]) => folders.map((folder) => keyOf(folder, device)));
  const records = await collection().find({ _id: { $in: keys }, forIndexRead: true }, { projection: { folder: 1 } }).toArray();
  return new Set(records.map(({ folder }) => folder));
}

/**
 * Ends the records of devices added back to their folders.
 * @param {Map<string, string[]>} back device id -> folder ids
 * @returns {Promise<void>}
 */
async function cleared(back) {
  if (!back.size) return;
  const keys = [...back].flatMap(([device, folders]) => folders.map((folder) => keyOf(folder, device)));
  try {
    await collection().deleteMany({ _id: { $in: keys } });
  } catch (error) {
    log.error(`syncthingDroppedDevices - ${keys.join(', ')} not cleared: ${error.message}`);
  }
}

/**
 * Ends every record of a folder syncthing no longer holds.
 * @param {string} folder
 * @returns {Promise<void>}
 */
async function folderRemoved(folder) {
  try {
    await collection().deleteMany({ folder });
  } catch (error) {
    log.error(`syncthingDroppedDevices - records of folder ${folder} not cleared: ${error.message}`);
  }
}

module.exports = {
  addedBack,
  addedBackAfterIndexRead,
  cleared,
  dropped,
  folderRemoved,
  takenOutForIndexRead,
};
