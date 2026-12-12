import { MongoClient } from 'mongodb';
import { getSubnetConfig } from './subnet-config.js';
import { harnessNow } from './harness-clock.js';

const MONGO_URL = process.env.MONGO_URL || `mongodb://${getSubnetConfig().mongo}:27017`;

let sharedClient = null;

// The checkpoints FluxOS passes just before renaming a staging collection over a
// live one, and the staging collections themselves.
const SWAP_CHECKPOINTS = ['registry:beforeSwap', 'ipLocation:beforeSwap', 'addressRecord:beforeSwap'];
const STAGING_COLLECTIONS = new Set(['zelappsinformation_rebuild', 'ipranges_next', 'fluxnodeaddresses_rebuild']);

async function getClient() {
  if (!sharedClient) {
    sharedClient = new MongoClient(MONGO_URL);
    await sharedClient.connect();
  }
  return sharedClient;
}

export async function closeDb() {
  if (sharedClient) {
    await sharedClient.close();
    sharedClient = null;
  }
}

export function dbClient(nodeNum) {
  const prefix = `node${String(nodeNum).padStart(2, '0')}_`;

  const dbNames = {
    local: `${prefix}zelfluxlocal`,
    explorer: `${prefix}zelcashdata`,
    appsLocal: `${prefix}localzelapps`,
    appsGlobal: `${prefix}globalzelapps`,
    chainparams: `${prefix}chainparams`,
  };

  async function db(name) {
    const client = await getClient();
    return client.db(dbNames[name]);
  }

  // A component's entry on its app's runtime document, or null. Component and app
  // names are letters and digits: the first `_` divides an identifier, and one
  // without it names an app of one component, keyed by the app's name.
  async function componentState(identifier) {
    const cut = identifier.indexOf('_');
    const app = cut === -1 ? identifier : identifier.slice(cut + 1);
    const component = cut === -1 ? identifier : identifier.slice(0, cut);
    const localDb = await db('appsLocal');
    const doc = await localDb.collection('zelappsruntimestate')
      .findOne({ name: app }, { projection: { _id: 0, [`components.${component}`]: 1 } });
    return doc?.components?.[component] ?? null;
  }

  return {
    prefix,
    dbNames,
    // Makes this node's databases a copy of another node's, as a machine started
    // from a clone of that node's disk holds them. For a node not yet started.
    //
    // FluxOS replaces three collections whole, by renaming a staging collection
    // over the live one: the app registry, the IP location table and the address
    // record. A rename over a collection being read ends the read. The source's
    // three swaps are held at their checkpoints for the copy, so none starts its
    // rename while the copy runs; a swap already past its checkpoint when the hold
    // took effect renames once more at most. The copy compares every collection's
    // uuid before and after, and copies again while one changed: three writers
    // allow at most three such passes. Staging collections are scratch each
    // writer drops and refills before use, and are not copied.
    //
    // @param {number} sourceNum The source node's number.
    // @param {object} sourceClient The source node's client, which holds the checkpoints.
    async cloneFrom(sourceNum, sourceClient) {
      const client = await getClient();
      const source = dbClient(sourceNum);
      const uuids = async () => {
        const seen = new Map();
        // eslint-disable-next-line no-restricted-syntax
        for (const name of Object.keys(dbNames)) {
          // eslint-disable-next-line no-await-in-loop
          const collections = await client.db(source.dbNames[name]).listCollections({ type: 'collection' }).toArray();
          collections
            .filter(({ name: collection }) => !STAGING_COLLECTIONS.has(collection))
            .forEach(({ name: collection, info }) => seen.set(`${name}.${collection}`, info.uuid.toString('hex')));
        }
        return seen;
      };
      const copy = async () => {
        // eslint-disable-next-line no-restricted-syntax
        for (const name of Object.keys(dbNames)) {
          const from = client.db(source.dbNames[name]);
          // eslint-disable-next-line no-await-in-loop
          await client.db(dbNames[name]).dropDatabase();
          // eslint-disable-next-line no-await-in-loop
          const collections = await from.listCollections({ type: 'collection' }, { nameOnly: true }).toArray();
          // eslint-disable-next-line no-restricted-syntax
          for (const { name: collection } of collections.filter((c) => !STAGING_COLLECTIONS.has(c.name))) {
            // eslint-disable-next-line no-await-in-loop
            await from.collection(collection).aggregate([{ $out: { db: dbNames[name], coll: collection } }]).toArray();
          }
        }
      };
      const unchanged = (before, after) => before.size === after.size
        && [...before].every(([key, uuid]) => after.get(key) === uuid);

      await Promise.all(SWAP_CHECKPOINTS.map((name) => sourceClient.holdCheckpoint(name)));
      try {
        for (let pass = 1; pass <= SWAP_CHECKPOINTS.length + 1; pass += 1) {
          // eslint-disable-next-line no-await-in-loop
          const before = await uuids();
          // eslint-disable-next-line no-await-in-loop
          const copied = await copy().then(() => true, (err) => {
            if (!/renamed|dropped|NamespaceNotFound|QueryPlanKilled/i.test(err.message)) throw err;
            return false;
          });
          // eslint-disable-next-line no-await-in-loop
          if (copied && unchanged(before, await uuids())) return;
        }
        throw new Error(`cloneFrom: node ${sourceNum} replaced a collection on every pass with its swaps held`);
      } finally {
        await Promise.all(SWAP_CHECKPOINTS.map((name) => sourceClient.releaseCheckpoint(name).catch(() => {})));
      }
    },

    async hashCounts() {
      const explorerDb = await db('explorer');
      const col = explorerDb.collection('zelappshashes');
      const [total, resolved, missing, notFound] = await Promise.all([
        col.countDocuments({}),
        col.countDocuments({ message: true }),
        col.countDocuments({ message: false, messageNotFound: { $ne: true } }),
        col.countDocuments({ messageNotFound: true }),
      ]);
      return { total, resolved, missing, notFound };
    },

    // The node's record of the UPnP mappings it asked its router for: one document
    // per `port/protocol`, written as upnpMappingRecord writes it, the record marked
    // as covering the router so that the start's cleanup reads it alone.
    async recordUpnpMappings(records) {
      const col = (await db('local')).collection('upnpmappings');
      // eslint-disable-next-line no-restricted-syntax
      for (const record of records) {
        const protocol = String(record.protocol || 'TCP').toUpperCase();
        // eslint-disable-next-line no-await-in-loop
        await col.updateOne({ _id: `${record.port}/${protocol}` }, { $set: { ...record, protocol } }, { upsert: true });
      }
      await col.updateOne({ _id: 'complete' }, { $set: { at: new Date() } }, { upsert: true });
    },

    // One mapping's record, or null once it has ended.
    async upnpMappingRecord(port, protocol = 'TCP') {
      const col = (await db('local')).collection('upnpmappings');
      return col.findOne({ _id: `${port}/${String(protocol).toUpperCase()}` });
    },

    // The address the node last adopted as its own, and the one it moved from.
    async ownAddressRecord() {
      const localDb = await db('local');
      return localDb.collection('ownaddress').findOne({ _id: 'own' });
    },

    // Forget that record, as a node that has never kept one.
    async forgetOwnAddress() {
      const localDb = await db('local');
      await localDb.collection('ownaddress').deleteMany({});
    },

    // The node keeps no record of when it was last alive, as on a node whose FluxOS
    // never wrote one: its next boot reads as a first boot.
    async forgetHeartbeat() {
      const localDb = await db('local');
      await localDb.collection('nodestartuptracker').deleteOne({ _id: 'heartbeat' });
    },

    // The node's own geolocation record: what it decided about its address.
    async nodeGeolocation() {
      const localDb = await db('local');
      return localDb.collection('geolocation').findOne({ _id: 'nodeGeolocation' });
    },

    async explorerHeight() {
      const explorerDb = await db('explorer');
      const doc = await explorerDb.collection('scannedheight').findOne({});
      return doc?.generalScannedHeight ?? 0;
    },

    async permanentMessageCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsmessages').countDocuments({});
    },

    async appSpecCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation').countDocuments({});
    },

    // A pending app message as the node stores it, client tag included, or null.
    async pendingMessage(hash) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappstemporarymessages').findOne({ hash }, { projection: { _id: 0 } });
    },

    async tempMessageCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappstemporarymessages').countDocuments({});
    },

    // How many pending app messages the node stores that match a query on their stored fields.
    async pendingMessageCount(query) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappstemporarymessages').countDocuments(query);
    },

    async seedTempMessages(rows) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappstemporarymessages').insertMany(rows.map((row) => ({ ...row })));
    },

    async tempMessageHashes() {
      const globalDb = await db('appsGlobal');
      const rows = await globalDb.collection('zelappstemporarymessages').find({}, { projection: { _id: 0, hash: 1 } }).toArray();
      return rows.map((row) => row.hash).sort();
    },

    async heldMessageHashes() {
      const globalDb = await db('appsGlobal');
      const rows = await globalDb.collection('zelappsheldmessages').find({}, { projection: { _id: 0, 'message.hash': 1 } }).toArray();
      return rows.map((row) => row.message.hash).sort();
    },

    async locationCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappslocation').countDocuments({});
    },

    async installingCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appsinstallinglocations').countDocuments({});
    },

    // Where this node holds an install in progress, straight from its store: the
    // route that answers it is cached.
    async installingLocations() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appsinstallinglocations').find({}, { projection: { _id: 0 } }).toArray();
    },

    // This node's tampering rows for an app, newest first, as /apps/tamperingevents
    // answers them, straight from its store: the route is cached.
    async tamperingEvents(appName) {
      const localDb = await db('local');
      return localDb.collection('apptamperingevents').find({ appName }, { projection: { _id: 0 } })
        .sort({ lastSeen: -1, detectedAt: -1 }).toArray();
    },

    async installingErrorCount() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appsInstallingErrorsLocations').countDocuments({});
    },

    async localAppCount() {
      const localDb = await db('appsLocal');
      return localDb.collection('zelappsinformation').countDocuments({});
    },

    // The apps this node holds, as /apps/installedapps lists them, from its own
    // table: the route is cached, and this is not.
    async localApps() {
      const localDb = await db('appsLocal');
      return localDb.collection('zelappsinformation').find({}, { projection: { _id: 0 } }).toArray();
    },

    // The names of the apps this node holds, from its own table: the route that
    // lists them is cached, and this is not.
    async localAppNames() {
      const localDb = await db('appsLocal');
      const rows = await localDb.collection('zelappsinformation').find({}, { projection: { _id: 0, name: 1 } }).toArray();
      return rows.map((row) => row.name);
    },

    // This node's view of where an app runs (the rows fluxapprunning messages
    // upsert and the empty-broadcast bug used to wipe).
    // This node's rows for the app at that address stay unexpired for `ms` from now,
    // as a production record does across a restart the harness's compressed record
    // would not outlive. Resolves to how many rows were found.
    async extendAppLocation(appName, ip, ms) {
      const globalDb = await db('appsGlobal');
      const host = String(ip).replace(/:\d+$/, '').replace(/\./g, '\\.');
      const { matchedCount } = await globalDb.collection('zelappslocation')
        .updateMany({ name: appName, ip: { $regex: `^${host}(:\\d+)?$` } }, { $set: { expireAt: new Date(Date.now() + ms) } });
      return matchedCount;
    },

    async getAppLocations(appName) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappslocation').find({ name: appName }).toArray();
    },

    async getAppLocationsByIp(ip) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappslocation').find({ ip }).toArray();
    },

    // A location's expiry on this node: its rows for the app at that address are
    // gone, as the TTL index removes them. Resolves to how many rows went.
    async expireAppLocation(appName, ip) {
      const globalDb = await db('appsGlobal');
      const host = String(ip).replace(/:\d+$/, '').replace(/\./g, '\\.');
      const { deletedCount } = await globalDb.collection('zelappslocation')
        .deleteMany({ name: appName, ip: { $regex: `^${host}(:\\d+)?$` } });
      return deletedCount;
    },

    // The restart attempts this node's reconciler has recorded for a component:
    // the burst window and the backoff ladder, as many entries as each holds.
    async restartAttempts(identifier) {
      const state = await componentState(identifier);
      return {
        burst: (state?.restart?.burstWindow ?? []).length,
        rungs: (state?.restart?.history ?? []).length,
      };
    },

    // What this node records of a component's volume image: its path, the
    // filesystem UUID it made it with, a shrink's intent, and a size owed to it;
    // null where the node has no runtime record of the component.
    async volumeRecord(identifier) {
      const state = await componentState(identifier);
      return state ? {
        path: state.volume?.imagePath ?? null,
        fsUuid: state.volume?.fsUuid ?? null,
        shrinkIntent: state.volume?.shrinkIntent ?? null,
        resizeOwed: state.volume?.resizeOwed ?? null,
      } : null;
    },

    // The version this node announces an app at while its update switches, or
    // null when no switch of it is in progress.
    async switchingFrom(appName) {
      const localDb = await db('appsLocal');
      const doc = await localDb.collection('zelappsruntimestate').findOne({ name: appName }, { projection: { _id: 0, update: 1 } });
      return doc?.update?.switchingFrom ?? null;
    },

    // A component's stop lock as this node holds it, or null where the node has
    // no runtime record of it.
    async operatorLock(identifier) {
      const state = await componentState(identifier);
      return state ? {
        stopped: state.operator?.stopped === true,
        force: state.operator?.force === true,
        changedAt: state.operator?.changedAt ?? null,
      } : null;
    },

    // Whether an unfinished restore holds the component: true, false, or null
    // where the node has no runtime record of it.
    async restoreUnfinished(identifier) {
      const state = await componentState(identifier);
      return state ? state.restore?.unfinished === true : null;
    },

    // The generation of the app's g: folders this node holds ({ n, by, members }),
    // and the one it held when it last reset them ({ n, by }); null for none.
    async folderGeneration(name) {
      const localDb = await db('appsLocal');
      const doc = await localDb.collection('zelappsruntimestate').findOne({ name }, { projection: { _id: 0, generation: 1, resetIn: 1 } });
      return { generation: doc?.generation ?? null, resetIn: doc?.resetIn ?? null };
    },

    // The app's fence on this node ({ since }), or null.
    async fenced(name) {
      const localDb = await db('appsLocal');
      const doc = await localDb.collection('zelappsruntimestate').findOne({ name }, { projection: { _id: 0, fenced: 1 } });
      return doc?.fenced ?? null;
    },

    // The app's leaving mark on this node ({ since, reason }), or null.
    async leaving(name) {
      const localDb = await db('appsLocal');
      const doc = await localDb.collection('zelappsruntimestate').findOne({ name }, { projection: { _id: 0, leaving: 1 } });
      return doc?.leaving ?? null;
    },

    // This node's app state event log, filtered.
    async appStateEvents(query = {}) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents').find(query).toArray();
    },

    // The removals of an app this node has stored, from any node, whichever
    // message form carried them.
    async removalsOf(appName) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents')
        .find({ type: 'appremoved', removedNames: appName.toLowerCase() }).toArray();
    },

    // This node's stored state events for one node, optionally of one type.
    async getAppStateEvents({ ip, type } = {}) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents').find({ ip, ...(type ? { type } : {}) }).toArray();
    },

    async eventCounts() {
      const globalDb = await db('appsGlobal');
      const col = globalDb.collection('appstateevents');
      const hasCollection = await globalDb.listCollections({ name: 'appstateevents' }).hasNext();
      if (!hasCollection) return { total: 0 };
      const total = await col.countDocuments({});
      return { total };
    },

    async chainMessageCount() {
      const cpDb = await db('chainparams');
      const hasCollection = await cpDb.listCollections({ name: 'chainmessages' }).hasNext();
      if (!hasCollection) return 0;
      return cpDb.collection('chainmessages').countDocuments({});
    },

    async chainMessages() {
      const cpDb = await db('chainparams');
      const hasCollection = await cpDb.listCollections({ name: 'chainmessages' }).hasNext();
      if (!hasCollection) return [];
      return cpDb.collection('chainmessages').find({}).toArray();
    },

    // residentialNodeDosService's settling window. Persisted so that restarting
    // FluxOS cannot restart the clock; a suite reads it to tell "held" from
    // "evacuating", and writes it to put the window in the past.
    async residentialMarker() {
      const localDb = await db('local');
      return localDb.collection('nodestartuptracker').findOne({ _id: 'residentialDos' });
    },

    // Serve the settling window without waiting it out.
    //
    // The gate counts time the node OBSERVED the verdict, not time that passed,
    // so backdating residentialSince alone no longer serves it - that field is
    // kept for the operator reading the record. observedMs is what the node
    // compares against residentialSettleMs, and lastConfirmedAt is set to now so
    // the node's next tick credits nothing on top and the total stays put.
    async serveSettleWindow(observedMs = 48 * 60 * 60 * 1000) {
      const localDb = await db('local');
      const now = Date.now();
      await localDb.collection('nodestartuptracker').updateOne(
        { _id: 'residentialDos' },
        { $set: { residentialSince: now - observedMs, lastConfirmedAt: now, observedMs } },
        { upsert: true },
      );
    },

    async geolocation() {
      const localDb = await db('local');
      return localDb.collection('geolocation').findOne({ _id: 'nodeGeolocation' });
    },

    async clearExplorer() {
      const explorerDb = await db('explorer');
      const collections = await explorerDb.listCollections().toArray();
      for (const col of collections) {
        if (col.name !== 'scannedheight') {
          await explorerDb.collection(col.name).deleteMany({});
        }
      }
    },

    async clearAppsGlobal() {
      const globalDb = await db('appsGlobal');
      const collections = await globalDb.listCollections().toArray();
      for (const col of collections) {
        await globalDb.collection(col.name).deleteMany({});
      }
    },

    async clearAll() {
      await this.clearExplorer();
      await this.clearAppsGlobal();
      const localDb = await db('appsLocal');
      const localCols = await localDb.listCollections().toArray();
      for (const col of localCols) {
        await localDb.collection(col.name).deleteMany({});
      }
    },

    async seedScannedHeight(height) {
      const explorerDb = await db('explorer');
      await explorerDb.collection('scannedheight').updateOne(
        {},
        { $set: { generalScannedHeight: height } },
        { upsert: true },
      );
    },

    async seedAppHash(hash, height, resolved = false) {
      const explorerDb = await db('explorer');
      await explorerDb.collection('zelappshashes').insertOne({
        hash,
        height,
        txid: hash,
        txIndex: 0,
        value: 200000000,
        message: resolved,
        messageNotFound: false,
        createdAt: new Date(),
      });
    },

    // The node's record of an app payment, including its position in the block.
    async appHashRecord(hash) {
      const explorerDb = await db('explorer');
      return explorerDb.collection('zelappshashes').findOne({ hash }, { projection: { _id: 0 } });
    },

    // Remove a payment record's position, leaving it as a record made before
    // positions were recorded.
    async unsetTxIndex(hash) {
      const explorerDb = await db('explorer');
      const result = await explorerDb.collection('zelappshashes').updateOne({ hash }, { $unset: { txIndex: '' } });
      if (result.matchedCount !== 1) throw new Error(`no payment record for ${hash}`);
    },

    // Record a payment at another height, as a record written from a block that later left the
    // chain carries it.
    async setAppHashHeight(hash, height) {
      const explorerDb = await db('explorer');
      const result = await explorerDb.collection('zelappshashes').updateOne({ hash }, { $set: { height } });
      if (result.matchedCount !== 1) throw new Error(`no payment record for ${hash}`);
    },

    // Mark a payment record as one whose transaction the chain does not hold.
    async markNotOnChain(hash) {
      const explorerDb = await db('explorer');
      const result = await explorerDb.collection('zelappshashes').updateOne({ hash }, { $set: { notOnChain: true } });
      if (result.matchedCount !== 1) throw new Error(`no payment record for ${hash}`);
    },

    // Store a permanent message at another height, as one placed by such a record was.
    async setPermanentMessageHeight(hash, height) {
      const globalDb = await db('appsGlobal');
      const result = await globalDb.collection('zelappsmessages').updateOne({ hash }, { $set: { height } });
      if (result.matchedCount !== 1) throw new Error(`no permanent message for ${hash}`);
    },

    // Every registry row this node holds for an app, straight from its store.
    async appSpecRows(name) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation').find({ name }, { projection: { _id: 0 } }).toArray();
    },

    // Whether this node holds the permanent message, straight from its store: the
    // route that answers it is cached.
    async holdsPermanentMessage(hash) {
      const globalDb = await db('appsGlobal');
      return (await globalDb.collection('zelappsmessages').countDocuments({ hash })) > 0;
    },

    async deletePermanentMessage(hash) {
      const globalDb = await db('appsGlobal');
      const result = await globalDb.collection('zelappsmessages').deleteOne({ hash });
      if (result.deletedCount !== 1) throw new Error(`no permanent message for ${hash}`);
    },

    // Every unpromoted copy of a message this node holds; answers how many there were.
    async deleteTemporaryMessages(hash) {
      const globalDb = await db('appsGlobal');
      return (await globalDb.collection('zelappstemporarymessages').deleteMany({ hash })).deletedCount;
    },

    async deleteAppHash(hash) {
      const explorerDb = await db('explorer');
      await explorerDb.collection('zelappshashes').deleteOne({ hash });
    },

    async writeHeartbeat({ lastAlive, shutdownReason, machineBootId }) {
      const localDb = await db('local');
      const update = { lastAlive };
      if (shutdownReason !== undefined) update.shutdownReason = shutdownReason;
      if (machineBootId !== undefined) update.machineBootId = machineBootId;
      await localDb.collection('nodestartuptracker').updateOne(
        { _id: 'heartbeat' },
        { $set: update },
        { upsert: true },
      );
    },

    // A COPY, because insertOne stamps _id onto the object it is handed and the
    // caller's app fixture is reused - seeded on several nodes, and read again to
    // build the app's next specification. An _id carried into that lands in the
    // hashed payload and in a later replaceOne, where mongo refuses it outright.
    // The specification row this node holds for one app. What a replayed
    // message has to produce on a node that was never given the message.
    async globalAppSpec(name) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation').findOne({ name });
    },

    async globalAppSpecs() {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsinformation').find({}, {
        projection: {
          _id: 0, name: 1, hash: 1, height: 1,
        },
      }).toArray();
    },

    // Puts a registry row back to an older specification behind the node's back: a
    // registry out of step with its message log, which only a rebuild repairs. For a
    // suite whose subject is that repair; a specification reaches a node through
    // app-delivery.js.
    async writeStaleGlobalAppSpec(spec) {
      const globalDb = await db('appsGlobal');
      const { _id: _ignored, ...replacement } = spec;
      await globalDb.collection('zelappsinformation').replaceOne({ name: spec.name }, replacement, { upsert: true });
    },

    // A message as the node holds one it received and has not yet seen paid for.
    async seedTemporaryMessage(msg) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappstemporarymessages').insertOne({ ...msg });
    },

    async seedPermanentMessage(msg) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappsmessages').insertOne({ ...msg });
    },

    async seedPermanentMessages(msgs) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappsmessages').insertMany(msgs.map((msg) => ({ ...msg })));
    },

    // The node's record of app payments its scan found: { hash, txid, height, txIndex, value,
    // message }. An entry without a position takes the next one at its height, in entry order.
    async seedAppHashes(entries) {
      const explorerDb = await db('explorer');
      const nextAtHeight = new Map();
      const records = entries.map((entry) => {
        if (Number.isInteger(entry.txIndex)) return { ...entry };
        const txIndex = nextAtHeight.get(entry.height) ?? 0;
        nextAtHeight.set(entry.height, txIndex + 1);
        return { ...entry, txIndex };
      });
      await explorerDb.collection('zelappshashes').insertMany(records);
    },

    async permanentMessages(query = {}) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappsmessages').find(query, { projection: { _id: 0 } }).toArray();
    },

    // The collections of one of the node's databases, by the key `db` takes ('appsGlobal', ...).
    async collectionNames(which) {
      const database = await db(which);
      return (await database.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
    },

    async appHashRecords(query = {}) {
      const explorerDb = await db('explorer');
      return explorerDb.collection('zelappshashes').find(query, { projection: { _id: 0 } }).toArray();
    },

    async insertAppHashRecord(record) {
      const explorerDb = await db('explorer');
      await explorerDb.collection('zelappshashes').insertOne(record);
    },

    async appHashIndexes() {
      const explorerDb = await db('explorer');
      return explorerDb.collection('zelappshashes').indexes();
    },

    async explainAppHashes(query) {
      const explorerDb = await db('explorer');
      const { executionStats } = await explorerDb.collection('zelappshashes').find(query).explain('executionStats');
      return executionStats;
    },

    async dropAppHashIndex(name) {
      const explorerDb = await db('explorer');
      await explorerDb.collection('zelappshashes').dropIndex(name);
    },

    async seedAppLocation({ name, ip, hash, broadcastedAt, runningSince }) {
      const globalDb = await db('appsGlobal');
      const ts = broadcastedAt ?? harnessNow();
      await globalDb.collection('zelappslocation').insertOne({
        name,
        ip,
        hash,
        broadcastedAt: new Date(ts),
        expireAt: new Date(ts + 125 * 60 * 1000),
        runningSince: runningSince ?? ts,
      });
    },

    async seedAppStateEvent(event) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('appstateevents').insertOne(event);
    },

    /**
     * The same, for a whole set, in ONE round trip.
     *
     * These events carry `broadcastedAt`, and the window that accepts them is
     * real - messageStore refuses a broadcast older than locationTtlS, which the
     * harness compresses to 63s. Seeding a few hundred of them an insertOne at a
     * time costs more wall-clock than the window itself, so the events expire
     * during their own seeding and the suite reads an empty location list rather
     * than a rejected message. Ordered, because a suite that seeds two broadcasts
     * from one node is usually proving which of them wins.
     */
    async updateAppStateEvents(query, set) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('appstateevents').updateMany(query, { $set: set });
    },

    async seedAppStateEvents(events) {
      if (!events.length) return;
      const globalDb = await db('appsGlobal');
      await globalDb.collection('appstateevents').insertMany(events, { ordered: true });
    },

    async seedLocalApp(spec) {
      const localDb = await db('appsLocal');
      await localDb.collection('zelappsinformation').insertOne(spec);
    },

    // The app as this node has it installed.
    async localApp(name) {
      const localDb = await db('appsLocal');
      return localDb.collection('zelappsinformation').findOne({ name }, { projection: { _id: 0 } });
    },

    // When this node took each app it holds: { name: placedAt }.
    async placements() {
      const localDb = await db('appsLocal');
      const records = await localDb.collection('zelappsruntimestate')
        .find({ placedAt: { $exists: true } }, { projection: { _id: 0, name: 1, placedAt: 1 } }).toArray();
      return Object.fromEntries(records.map(({ name, placedAt }) => [name, placedAt]));
    },

    async seedPlacement(name, placedAt) {
      const localDb = await db('appsLocal');
      await localDb.collection('zelappsruntimestate').updateOne({ name }, { $set: { name, placedAt: new Date(placedAt) } }, { upsert: true });
    },

    async deletePlacement(name) {
      const localDb = await db('appsLocal');
      await localDb.collection('zelappsruntimestate').updateOne({ name }, { $unset: { placedAt: '' } });
    },

    // This node's location row for one app at one address, or null.
    async appLocationAt(name, ip) {
      const globalDb = await db('appsGlobal');
      return globalDb.collection('zelappslocation').findOne({ name, ip }, { projection: { _id: 0 } });
    },

    async deleteAppLocation(name, ip) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappslocation').deleteMany({ name, ip });
    },

    async setAppLocationRunningSince(name, ip, runningSince) {
      const globalDb = await db('appsGlobal');
      await globalDb.collection('zelappslocation').updateOne({ name, ip }, { $set: { runningSince: new Date(runningSince) } });
    },


    async seedInstallingLocation({ name, ip, broadcastedAt }) {
      const globalDb = await db('appsGlobal');
      const ts = broadcastedAt ?? harnessNow();
      await globalDb.collection('appsinstallinglocations').insertOne({
        name,
        ip,
        broadcastedAt: new Date(ts),
        expireAt: new Date(ts + 15 * 60 * 1000),
      });
    },

    async seedInstallingError({ name, hash, ip, error, broadcastedAt }) {
      const globalDb = await db('appsGlobal');
      const ts = broadcastedAt ?? harnessNow();
      await globalDb.collection('appsInstallingErrorsLocations').insertOne({
        name,
        hash,
        ip,
        error,
        broadcastedAt: new Date(ts),
        expireAt: new Date(ts + 24 * 60 * 60 * 1000),
      });
    },

    // The signed policy bundle this node last verified, as policyArtifactRepository wrote
    // it. Read from mongo rather than from an endpoint because it is the only surface that
    // is neither cached nor derived: /flux/enterpriseappowners answers through apicache and
    // remembers its first SUCCESSFUL answer for an hour, so a suite that changes policy and
    // reads it twice is reading the first answer both times.
    //
    // THE PERSISTED COPY, AND IT LAGS ADOPTION. policyStore.adopt() writes memory, announces
    // to peers and publishes policy:bundleChanged, then persists WITHOUT awaiting the write -
    // deliberately, since a node already running on a bundle only loses it at the next boot.
    // So this answers null for a node that has adopted and not yet stored. Poll it; a single
    // sample compared across nodes reports a level fleet as out of step.
    // The node operator announcements this node keeps (nodeOperators.js), one per listed
    // node: { collateral, socketAddress, operator, broadcastedAt }, operator null where the
    // node announced none.
    async nodeOperators() {
      const globalDb = await db('appsGlobal');
      const members = await globalDb.collection('nodeoperators').find({}).toArray();
      return members.map((m) => ({
        collateral: m._id,
        socketAddress: m.message.data.socketAddress,
        operator: m.message.data.operator,
        broadcastedAt: m.message.data.broadcastedAt,
      }));
    },

    async policyBundle() {
      const localDb = await db('local');
      return localDb.collection('policydocuments').findOne({ _id: 'networkPolicy' });
    },

    // Forget the stored bundle, for the boot that has to resolve one from somewhere else.
    async deletePolicyBundle() {
      const localDb = await db('local');
      await localDb.collection('policydocuments').deleteOne({ _id: 'networkPolicy' });
    },
  };
}

/**
 * Sets the expiry of one node's location record of an app on every node of the fleet,
 * as an announcement the whole network heard would: a record one node holds and the
 * others do not is a state the network never reaches, and a node syncing from its
 * peers takes theirs.
 * @param {number} nodes How many nodes the fleet has.
 * @param {string} appName
 * @param {string} ip The holder's address (ip or ip:port).
 * @param {number} ms From now.
 * @returns {Promise<number[]>} The records matched on each node, by index.
 */
export async function extendAppLocationEverywhere(nodes, appName, ip, ms) {
  return Promise.all(Array.from({ length: nodes }, (_, i) => dbClient(i + 1).extendAppLocation(appName, ip, ms)));
}
