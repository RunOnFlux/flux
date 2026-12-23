const { StringDecoder } = require('string_decoder');
const config = require('config');
const dbHelper = require('../dbHelper');
const messageHelper = require('../messageHelper');
const verificationHelper = require('../verificationHelper');
const serviceHelper = require('../serviceHelper');
const messageVerifier = require('./messageVerifier');
const appValidator = require('../appRequirements/appValidator');
const { specificationFormatter } = require('../utils/appSpecHelpers');
const { checkAndDecryptAppSpecs } = require('../utils/enterpriseHelper');
const { verifyEnterpriseCarriesNoPlainSpec } = require('../utils/enterpriseSpec');
const { verifyAppNameAndOwner } = require('../utils/appIdentity');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const { serialiseAndSignFluxBroadcast } = require('../utils/fluxBroadcastHelper');
const { peerManager } = require('../utils/peerState');
const fluxCommunicationUtils = require('../fluxCommunicationUtils');
const { openEphemeralConnection } = require('../fluxCommunication');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const { normalizeSocketAddress } = require('../utils/socketAddressUtils');
const { CLOSE_CODES } = require('../utils/FluxPeerSocket');
const { appSyncEvents, EVENTS } = require('../utils/appSyncEvents');
const { HASH_EXPIRY_BLOCKS, HASH_RETRY_BACKOFF } = require('../utils/appConstants');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const globalState = require('../utils/globalState');
const { isBefore, messagesThatCount } = require('../utils/appMessageChain');
const { invalidMessages } = require('../invalidMessages');
const { readMessageLog } = require('./permanentMessageLog');
const { MessageStage } = require('./messageStage');
const { forEachLimited } = require('../utils/forEachLimited');
const { registryOperation, registryWritten } = require('../utils/registryCache');
const { Privilege, authOf } = require('../utils/privileges');

const appsHashesCollection = config.database.daemon.collections.appsHashes;
const globalAppsMessages = config.database.appsglobal.collections.appsMessages;
const globalAppsTempMessages = config.database.appsglobal.collections.appsTemporaryMessages;

const SETTLE_TIME_MS = config.fluxapps.hashSyncSettleMs ?? 4000;
const RESPONSE_TIME_PER_HASH_MS = config.fluxapps.hashSyncResponseTimePerHashMs ?? 150;
const BUFFER_MS = config.fluxapps.hashSyncBufferMs ?? 5000;
const MAX_ROUNDS = config.fluxapps.hashSyncMaxRounds ?? 4;
const PEERS_PER_ROUND = config.fluxapps.hashSyncPeersPerRound ?? 3;
const EPHEMERAL_PEERS_COUNT = config.fluxapps.hashSyncEphemeralPeers ?? 5;
// A message is gossiped to every node, so a synced node holds it: one this many
// nodes were asked for and none sent is taken to be scarce, and asked for again
// later each time. Asked of fewer, it is asked for again at the next block, of
// nodes not asked yet.
const REACHED_BEFORE_BACKOFF = config.fluxapps.hashSyncReachedBeforeBackoff ?? 5;
// hash -> the nodes asked for its message since it was first missing, or last backed
// off, that were still connected when the wait for their answers ended. No node says
// it does not hold a message, so these are the nodes that did not send it.
/** @type {Map<string, Set<string>>} */
const askedFor = new Map();
// More messages missing than this are fetched from peers' logs before they are asked for by
// hash: one fluxapprequest v2 carries no more.
const BULK_FETCH_OVER = 500;
const BULK_RETRY_MAX_BLOCKS = 64;
// peer -> the hashes still asked for at every block whose messages its log, read to its end,
// did not hold. Its log is not read for them again.
/** @type {Map<string, Set<string>>} */
const notInLogOf = new Map();
// Bulk fetches in a row that did not finish, and the height the next may run at.
let bulkFetchesUnfinished = 0;
let bulkFetchDueAt = 0;

let syncRunning = false;
// Whether what a bulk fetch cut short by a stop left staged is gone.
let leftStageDiscarded = false;

// The message right before one in the log, in (height, timestamp) order - the order
// getPreviousAppSpecifications and appMessageChain use, so a registration and an update paid in
// one block are in the same order for a bulk-synced node as for a live one. specs is sorted by
// (height, timestamp).
function findPrevSpec(specs, height, timestamp = -Infinity) {
  let lo = 0;
  let hi = specs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (isBefore(specs[mid], height, timestamp)) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? specs[lo - 1] : null;
}

async function getMissingHashes(options = {}) {
  const { force = false, currentHeight = 0 } = options;
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.daemon.database);
  // A payment whose transaction is not on the chain (notOnChain) has no message to fetch, and one
  // whose block a reorganisation replaced has none until a block pays it again.
  const query = { message: false, notOnChain: { $ne: true }, replaced: { $exists: false } };
  if (!force) {
    query.messageNotFound = { $ne: true };
    query.$or = [
      { nextRetryHeight: { $exists: false } },
      { nextRetryHeight: { $lte: currentHeight } },
    ];
  }
  const projection = {
    projection: {
      _id: 0, txid: 1, hash: 1, height: 1, value: 1, message: 1, messageNotFound: 1, syncAttempts: 1, retryFromHeight: 1,
    },
  };
  const results = await dbHelper.findInDatabase(database, appsHashesCollection, query, projection);
  results.sort((a, b) => a.height - b.height);
  return results.filter((r) => {
    if (force) return true;
    return !invalidMessages.find((m) => m.hash === r.hash && m.txid === r.txid);
  });
}

/**
 * Reads the `data` array of a JSON envelope written in pieces, handing each object in it to
 * `onObject` as soon as it is complete. `write` throws once an object still incomplete runs past
 * config.fluxapps.gossipMessageMaxBytes characters, longer than any message a node takes from a
 * peer.
 * @param {function(object): void} onObject
 * @returns {{write: function(string): void}}
 */
function createJsonArrayExtractor(onObject) {
  const longestObject = config.fluxapps.gossipMessageMaxBytes;
  let buffer = '';
  let scanPos = 0;
  let inDataArray = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;

  return {
    write(chunk) {
      buffer += chunk;
      while (scanPos < buffer.length) {
        const ch = buffer[scanPos];
        if (!inDataArray) {
          const idx = buffer.indexOf('"data":[', scanPos);
          if (idx === -1) {
            const keep = Math.max(0, buffer.length - 20);
            buffer = buffer.slice(keep);
            scanPos = 0;
            return;
          }
          scanPos = idx + 8;
          inDataArray = true;
          continue;
        }
        if (escaped) { escaped = false; scanPos += 1; continue; }
        if (ch === '\\' && inString) { escaped = true; scanPos += 1; continue; }
        if (ch === '"') { inString = !inString; scanPos += 1; continue; }
        if (inString) { scanPos += 1; continue; }
        if (ch === '{') {
          if (depth === 0) objStart = scanPos;
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0 && objStart !== -1) {
            try { onObject(JSON.parse(buffer.slice(objStart, scanPos + 1))); } catch (e) { /* skip malformed */ }
            objStart = -1;
          }
        } else if (ch === ']' && depth === 0) {
          buffer = '';
          scanPos = 0;
          return;
        }
        scanPos += 1;
      }
      if (objStart !== -1) {
        buffer = buffer.slice(objStart);
        scanPos -= objStart;
        objStart = 0;
        if (buffer.length > longestObject) throw new Error(`a message in the log runs past ${longestObject} characters`);
      } else {
        buffer = '';
        scanPos = 0;
      }
    },
  };
}

const BULK_FETCH_BATCH_SIZE = 500;
const BULK_FETCH_IDLE_MS = config.fluxapps.hashSyncBulkIdleMs ?? 120000;
// Two runs of missing messages are asked for in one request when fewer than this many app
// payments this node already holds lie between them.
const RANGE_GAP_PAYMENTS = 2000;
// Apps whose messages are verified at once. Each enterprise message is decrypted through
// fluxbenchd, which takes 20 calls at once from all its callers together. A decrypt it refuses
// as busy is asked again (enterpriseHelper); one that still fails leaves that message stored
// without its contents checked.
const VERIFY_CONCURRENCY = config.fluxapps.hashSyncVerifyConcurrency ?? 4;
// Enterprise apps whose latest decrypted spec a hash sync keeps.
const DECRYPTED_SPECS_KEPT = 1000;

/**
 * The latest decrypted spec of each enterprise app a hash sync has verified, so an update is
 * checked against its predecessor without decrypting the predecessor again. One entry per app,
 * at most DECRYPTED_SPECS_KEPT apps, the earliest stored dropped first. A spec not held here is
 * decrypted.
 */
class LatestDecryptedSpecs {
  #byApp = new Map();

  /**
   * @param {string} appName
   * @param {string} hash the message whose decrypted spec is wanted
   * @returns {object|null} the formatted decrypted spec, or null when this is not the app's latest
   */
  get(appName, hash) {
    const latest = this.#byApp.get(appName);
    return latest?.hash === hash ? latest.spec : null;
  }

  /**
   * @param {string} appName
   * @param {string} hash the verified message
   * @param {object} spec its formatted decrypted spec
   */
  set(appName, hash, spec) {
    this.#byApp.delete(appName);
    this.#byApp.set(appName, { hash, spec });
    if (this.#byApp.size > DECRYPTED_SPECS_KEPT) this.#byApp.delete(this.#byApp.keys().next().value);
  }
}

/**
 * The first index of a sorted array whose value is not below `value`.
 * @param {number[]} sorted ascending
 * @param {number} value
 * @returns {number}
 */
function lowerBound(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The block height ranges to ask peers for: every height holding a missing message, with two
 * neighbouring runs joined when fewer than RANGE_GAP_PAYMENTS app payments lie strictly between
 * them.
 * @param {number[]} missingHeights ascending
 * @param {number[]} paymentHeights ascending, the height of every app payment this node recorded
 * @returns {{fromHeight: number, toHeight: number}[]}
 */
function planRanges(missingHeights, paymentHeights) {
  const ranges = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const height of missingHeights) {
    const last = ranges[ranges.length - 1];
    const between = last ? lowerBound(paymentHeights, height) - lowerBound(paymentHeights, last.toHeight + 1) : 0;
    if (last && between < RANGE_GAP_PAYMENTS) last.toHeight = height;
    else ranges.push({ fromHeight: height, toHeight: height });
  }
  return ranges;
}

/**
 * The body of a peer's streamed response, failing once the peer has sent nothing for
 * BULK_FETCH_IDLE_MS. Only time spent waiting on the peer counts. The request's own timeout bounds
 * the wait for the response's headers and ends with them.
 * @param {{data: import('stream').Readable, request: import('http').ClientRequest}} response
 * @param {{key: string}} peer
 * @returns {AsyncGenerator<Buffer>}
 */
async function* bodyWithIdleLimit(response, peer) {
  response.request.setTimeout(0);
  const body = response.data;
  function abandon() {
    body.destroy(new Error(`no data from ${peer.key} for ${BULK_FETCH_IDLE_MS / 1000}s`));
  }
  let idle = setTimeout(abandon, BULK_FETCH_IDLE_MS);
  try {
    // eslint-disable-next-line no-restricted-syntax
    for await (const chunk of body) {
      clearTimeout(idle);
      yield chunk;
      idle = setTimeout(abandon, BULK_FETCH_IDLE_MS);
    }
  } finally {
    clearTimeout(idle);
  }
}

/**
 * Stages what a peer's log of one height range holds of the missing messages.
 * @param {{ip: string, port: string|number}} peer
 * @param {{fromHeight: number, toHeight: number}} range
 * @param {MessageStage} stage
 * @param {{received: number, refused: number}} outcome counts each message the peer sent, and
 *   each the stage did not take
 */
async function stageRangeFromPeer(peer, range, stage, outcome) {
  const response = await serviceHelper.axiosGet(
    `http://${peer.ip}:${peer.port}/apps/permanentmessagesbyheight`,
    { params: range, responseType: 'stream', timeout: BULK_FETCH_IDLE_MS },
  );
  try {
    // eslint-disable-next-line no-restricted-syntax
    for await (const message of readMessageLog(bodyWithIdleLimit(response, peer))) {
      outcome.received += 1;
      // eslint-disable-next-line no-await-in-loop
      if (!await stage.add(message)) outcome.refused += 1;
    }
  } finally {
    response.data.destroy();
  }
}

/**
 * Stages what a peer's whole message log holds of the missing messages, from the route every
 * version serves.
 * @param {{ip: string, port: string|number}} peer
 * @param {MessageStage} stage
 * @param {{received: number, refused: number}} outcome counts each message the peer sent, and
 *   each the stage did not take
 */
async function stageWholeLogFromPeer(peer, stage, outcome) {
  const response = await serviceHelper.axiosGet(
    `http://${peer.ip}:${peer.port}/apps/permanentmessages`,
    { responseType: 'stream', timeout: BULK_FETCH_IDLE_MS },
  );
  const received = [];
  const extractor = createJsonArrayExtractor((message) => received.push(message));
  const decoder = new StringDecoder('utf8');
  try {
    // eslint-disable-next-line no-restricted-syntax
    for await (const chunk of bodyWithIdleLimit(response, peer)) {
      extractor.write(decoder.write(chunk));
      // eslint-disable-next-line no-restricted-syntax
      for (const message of received.splice(0)) {
        outcome.received += 1;
        // eslint-disable-next-line no-await-in-loop
        if (!await stage.add(message)) outcome.refused += 1;
      }
    }
  } finally {
    response.data.destroy();
  }
}

/**
 * Record that a peer's log, read to its end, held no message for `hashes`.
 * @param {string} peerKey
 * @param {string[]} hashes
 */
function recordNotInLog(peerKey, hashes) {
  if (!notInLogOf.has(peerKey)) notInLogOf.set(peerKey, new Set());
  hashes.forEach((hash) => notInLogOf.get(peerKey).add(hash));
}

/**
 * The peers whose logs are known not to hold all but a few of the missing messages, few enough
 * to be asked for by hash.
 * @param {{hash: string}[]} missingHashes
 * @returns {Set<string>} Their keys.
 */
function peersNotWorthReading(missingHashes) {
  return new Set([...notInLogOf].filter(([, lacking]) => missingHashes.filter(({ hash }) => !lacking.has(hash)).length <= BULK_FETCH_OVER)
    .map(([key]) => key));
}

/**
 * Set when the next bulk fetch may run: at once after one that finished, and after 1, 2, 4 …
 * blocks, at most BULK_RETRY_MAX_BLOCKS, while they do not finish.
 * @param {boolean} finished Whether every log was read to its end and every message it held stored.
 * @param {number} currentHeight
 */
function scheduleBulkFetch(finished, currentHeight) {
  bulkFetchesUnfinished = finished ? 0 : bulkFetchesUnfinished + 1;
  bulkFetchDueAt = finished ? 0 : currentHeight + Math.min(2 ** (bulkFetchesUnfinished - 1), BULK_RETRY_MAX_BLOCKS);
}

/**
 * Keep what bulk fetches found out only while more messages than one request carries go on being
 * asked for at every block, and only about those.
 * @param {Set<string>} stillDue The hashes due at the next block.
 */
function keepBulkFetchesFor(stillDue) {
  if (stillDue.size <= BULK_FETCH_OVER) {
    notInLogOf.clear();
    scheduleBulkFetch(true);
    return;
  }
  notInLogOf.forEach((lacking) => lacking.forEach((hash) => { if (!stillDue.has(hash)) lacking.delete(hash); }));
}

/**
 * Stages the missing messages from peers in turn. Each peer is asked for the height ranges of
 * what is still unstaged, worked out from this node's own payment records; a peer that does not
 * serve the log by height is asked for its whole log instead. A peer that fails part way, or holds
 * only part of what is asked, keeps what it delivered, and the next peer is asked only for the rest.
 * @param {{ip: string, port: string|number, key: string}[]} peers
 * @param {MessageStage} stage
 * @param {number[]} paymentHeights ascending
 * @returns {Promise<{peer: string, route: string, ranges: number, received: number, refused: number, staged: number, error?: string}[]>}
 */
async function stageFromPeers(peers, stage, paymentHeights) {
  const fetched = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const peer of peers) {
    const ranges = planRanges(stage.unstagedHeights(), paymentHeights);
    if (ranges.length === 0) break;

    const before = stage.size;
    const startedAt = process.hrtime.bigint();
    const outcome = {
      peer: peer.key, route: 'byHeight', ranges: ranges.length, received: 0, refused: 0, staged: 0,
    };
    try {
      // eslint-disable-next-line no-restricted-syntax
      for (const range of ranges) {
        // eslint-disable-next-line no-await-in-loop
        await stageRangeFromPeer(peer, range, stage, outcome);
      }
    } catch (error) {
      if (error.response?.status === 404) {
        outcome.route = 'wholeLog';
        // eslint-disable-next-line no-await-in-loop
        await stageWholeLogFromPeer(peer, stage, outcome).catch((wholeLogError) => { outcome.error = wholeLogError.message; });
      } else {
        outcome.error = error.message;
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await stage.flush().catch((flushError) => { outcome.error = outcome.error ? `${outcome.error}; ${flushError.message}` : flushError.message; });
    outcome.staged = stage.size - before;
    if (!outcome.error) recordNotInLog(peer.key, stage.unstagedHashes());
    const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
    log.info(`syncMissingHashes - Staged ${outcome.staged} of ${outcome.received} messages from ${peer.key} (${outcome.route}, ${ranges.length} ranges) in ${seconds.toFixed(1)}s`
      + `${outcome.refused ? `, ${outcome.refused} not taken (not storable or over ${config.fluxapps.gossipMessageMaxBytes} bytes)` : ''}`
      + `${outcome.error ? `, then: ${outcome.error}` : ''}`);
    fetched.push(outcome);
  }
  return fetched;
}

/**
 * The height of every app payment this node recorded on chain, ascending.
 * @returns {Promise<number[]>}
 */
async function appPaymentHeights() {
  const db = dbHelper.databaseConnection();
  const daemonDb = db.db(config.database.daemon.database);
  const payments = await dbHelper.findInDatabase(daemonDb, appsHashesCollection, { notOnChain: { $ne: true } }, { projection: { _id: 0, height: 1 } });
  return payments.map((payment) => payment.height).sort((a, b) => a - b);
}

/**
 * Fetches the missing messages from peers, then verifies and stores them.
 * @param {{ip: string, port: string|number, key: string}[]} peers
 * @param {Map<string, {txid: string, height: number, value: number}>} missing this node's own
 *   payment record of each hash it is missing, keyed by hash. Hashes verified here are removed.
 * @param {Function} [onProgress]
 * @returns {Promise<{processed: number, skipped: number, finished: boolean}>} finished: every log
 *   was read to its end, and this node holds every message they held
 */
async function bulkFetch(peers, missing, onProgress) {
  const stage = await MessageStage.open(missing);
  try {
    const fetched = await stageFromPeers(peers, stage, await appPaymentHeights());
    log.info(`syncMissingHashes - Staged ${stage.size} of ${missing.size} missing messages, verifying`);
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.HASHSYNC_BEFORE_VERIFY);

    let processed = 0;
    let skipped = 0;
    const decryptedSpecs = new LatestDecryptedSpecs();
    // eslint-disable-next-line no-restricted-syntax
    for await (const batch of stage.batches(BULK_FETCH_BATCH_SIZE)) {
      // eslint-disable-next-line no-await-in-loop
      const stats = await processMessages(batch, missing, onProgress, decryptedSpecs);
      processed += stats.processed;
      skipped += stats.skipped;
      // eslint-disable-next-line no-restricted-syntax
      for (const message of batch) missing.delete(message.hash);
    }

    log.info(`syncMissingHashes - Bulk fetch: ${processed} processed, ${skipped} skipped`);
    fluxEventBus.publish('hashSync:bulkFetched', {
      staged: fetched.reduce((sum, outcome) => sum + outcome.staged, 0), processed, skipped, peers: fetched,
    });
    const finished = fetched.every((outcome) => !outcome.error) && processed + skipped === stage.size;
    return { processed, skipped, finished };
  } finally {
    await stage.discard();
  }
}

/**
 * A peer's message with this node's chain facts for it: the txid, block height and payment its
 * own scan recorded for the hash. The peer's copy carries its own values for these, which are
 * never taken: they place the message on chain, and so decide which message is in force and when
 * its app expires.
 * @param {object} message as the peer sent it
 * @param {{txid: string, height: number, value: number}} record this node's payment record
 * @returns {object}
 */
function withOwnChainRecord(message, record) {
  if (message.txid !== record.txid || message.height !== record.height || message.valueSat !== record.value) {
    log.warn(`processMessages - ${message.hash}: peer sent txid ${message.txid} height ${message.height} valueSat ${message.valueSat}, `
      + `this node recorded txid ${record.txid} height ${record.height} value ${record.value}; storing this node's`);
  }
  return {
    ...message, txid: record.txid, height: record.height, valueSat: record.value,
  };
}

/**
 * Verifies and stores messages streamed from a peer.
 * @param {object[]} messages as the peer sent them
 * @param {Map<string, {txid: string, height: number, value: number}>} records this node's
 *   payment record of each hash, keyed by hash
 * @param {Function} [onProgress]
 * @param {LatestDecryptedSpecs} [decryptedSpecs] the run's decrypted specs, read and added to
 */
async function processMessages(messages, records, onProgress, decryptedSpecs = new LatestDecryptedSpecs()) {
  return registryOperation(async () => {
    const db = dbHelper.databaseConnection();
    const appsGlobalDb = db.db(config.database.appsglobal.database);
    const daemonDb = db.db(config.database.daemon.database);
    let processed = 0;
    let skipped = 0;
    let failed = 0;

    const placed = messages
      .filter((message) => records.has(message.hash))
      .map((message) => withOwnChainRecord(message, records.get(message.hash)));
    // (height, timestamp): the order findPrevSpec searches, and the one a same-block pair confirmed in
    placed.sort((a, b) => (a.height - b.height) || ((a.timestamp || 0) - (b.timestamp || 0)));
    const filtered = placed.filter((app) => app.valueSat !== null);

    const syncStatus = daemonServiceMiscRpcs.isDaemonSynced();
    const daemonHeight = syncStatus.data.height || 0;

    const prevOwnerMap = new Map();
    const CHUNK_SIZE = 2000;
    for (let offset = 0; offset < filtered.length; offset += CHUNK_SIZE) {
      const chunk = filtered.slice(offset, offset + CHUNK_SIZE);

      // 1. Batch existence check
      const chunkHashes = chunk.map((m) => m.hash);
      const existingDocs = await dbHelper.findInDatabase(
        appsGlobalDb, globalAppsMessages, { hash: { $in: chunkHashes } }, { projection: { _id: 0, hash: 1 } },
      );
      const existingSet = new Set(existingDocs.map((d) => d.hash));

      // 2. Batch mark existing hashes as message:true, the stored message following this node's
      // payment record
      if (existingSet.size > 0) {
        await messageVerifier.alignStoredMessagesWithPayments([...existingSet].map((hash) => ({ hash, ...records.get(hash) })));
        const hashOps = [...existingSet].map((hash) => ({
          updateOne: { filter: { hash }, update: { $set: { message: true, messageNotFound: false } } },
        }));
        await daemonDb.collection(appsHashesCollection).bulkWrite(hashOps, { ordered: false })
          .catch((err) => log.error(`processMessages hashMark: ${err.message}`));
        skipped += existingSet.size;
      }

      const newMessages = chunk.filter((m) => !existingSet.has(m.hash));
      if (newMessages.length === 0) {
        log.info(`syncMissingHashes - ${processed} processed, ${skipped} skipped, ${failed} failed of ${filtered.length}`);
        if (onProgress) onProgress({ processed, skipped, total: filtered.length });
        continue;
      }

      // 3. Pre-load previous app specs from DB for update messages in this chunk
      const updateNames = new Set();
      for (const msg of newMessages) {
        if (msg.type === 'fluxappupdate' || msg.type === 'zelappupdate') {
          const specs = msg.appSpecifications;
          if (specs) updateNames.add(specs.name);
        }
      }
      const prevSpecsMap = new Map();
      if (updateNames.size > 0) {
        const prevDocs = await appsGlobalDb.collection(globalAppsMessages)
          .find({ 'appSpecifications.name': { $in: [...updateNames] } })
          .project({ _id: 0 })
          // a same-block tie in the order getPreviousAppSpecifications and appMessageChain use
          .sort({ height: 1, timestamp: 1 })
          .toArray();
        for (const doc of prevDocs) {
          const name = doc.appSpecifications?.name;
          if (!name) continue;
          if (!prevSpecsMap.has(name)) prevSpecsMap.set(name, []);
          prevSpecsMap.get(name).push(doc);
        }
      }

      // Who holds a name is decided by the chain (appMessageChain): an update is verified against
      // the message before it among those that count, from this node's payment records.
      const paymentFacts = await dbHelper.appPaymentFacts(
        daemonDb,
        [...[...prevSpecsMap.values()].flat(), ...newMessages].map((message) => message.hash),
      );
      const countedBefore = (list) => messagesThatCount(
        list.filter((message) => !paymentFacts.notOnChain.has(message.hash)),
        paymentFacts.positions,
      );

      // 4. Verify each app's messages in height order, VERIFY_CONCURRENCY apps at once. A message is
      // checked only against its own app's earlier messages, and none is stored until all are checked.
      const verified = new Map();
      const messagesByApp = new Map();
      for (const appMessage of newMessages) {
        const appName = serviceHelper.ensureString(appMessage.appSpecifications?.name);
        if (!messagesByApp.has(appName)) messagesByApp.set(appName, []);
        messagesByApp.get(appName).push(appMessage);
      }

      // eslint-disable-next-line no-inner-declarations
      async function verifyAppMessages(appMessages) {
        for (const appMessage of appMessages) {
          try {
            const specifications = appMessage.appSpecifications;
            if (!specifications) continue;

            const appSpecFormatted = specificationFormatter(specifications);
            let appSpecDecrypted = null;
            const messageVersion = serviceHelper.ensureNumber(appMessage.version);
            const messageTimestamp = serviceHelper.ensureNumber(appMessage.timestamp);
            const height = serviceHelper.ensureNumber(appMessage.height);
            const valueSat = serviceHelper.ensureNumber(appMessage.valueSat);
            const isRegistration = appMessage.type === 'fluxappregister' || appMessage.type === 'zelappregister';

            await messageVerifier.verifyAppHash(appMessage);

            verifyEnterpriseCarriesNoPlainSpec(specifications);

            if (appSpecFormatted.version >= 8 && appSpecFormatted.enterprise) {
              try {
                verifyAppNameAndOwner(appSpecFormatted.name, appSpecFormatted.owner);
                const decrypted = await checkAndDecryptAppSpecs(
                  appSpecFormatted,
                  { daemonHeight: height, owner: appSpecFormatted.owner },
                );
                const formattedDecrypted = specificationFormatter(decrypted);
                await appValidator.verifyAppSpecifications(formattedDecrypted, height);
                appSpecDecrypted = formattedDecrypted;
              } catch (err) {
                log.warn(`processMessages enterprise decrypt skipped for ${appSpecFormatted.name}: ${err.message}`);
              }
            } else {
              await appValidator.verifyAppSpecifications(appSpecFormatted, height);
            }

            const permMsg = {
              type: appMessage.type,
              version: messageVersion,
              appSpecifications: appSpecFormatted,
              hash: appMessage.hash,
              timestamp: messageTimestamp,
              signature: appMessage.signature,
              txid: serviceHelper.ensureString(appMessage.txid),
              height,
              valueSat,
            };

            if (isRegistration) {
              await messageVerifier.verifyAppMessageSignature(
                appMessage.type, messageVersion, appSpecFormatted, messageTimestamp, appMessage.signature,
              );
            } else {
              const prevSpecsList = prevSpecsMap.get(appSpecFormatted.name);
              const prevMsg = prevSpecsList ? findPrevSpec(countedBefore(prevSpecsList), height, messageTimestamp) : null;
              if (!prevMsg) {
                failed += 1;
                continue;
              }
              const prevSpecs = prevMsg.appSpecifications;
              let prevSpecsForVerification = prevSpecs;
              if (prevSpecs.version >= 8 && prevSpecs.enterprise) {
                try {
                  verifyAppNameAndOwner(prevSpecs.name, prevSpecs.owner);
                  prevSpecsForVerification = decryptedSpecs.get(appSpecFormatted.name, prevMsg.hash)
                    ?? specificationFormatter(await checkAndDecryptAppSpecs(
                      prevSpecs, { daemonHeight: prevMsg.height, owner: prevSpecs.owner },
                    ));
                } catch (err) {
                  log.warn(`processMessages prevSpec decrypt skipped for ${appSpecFormatted.name}: ${err.message}`);
                }
              }
              try {
                await messageVerifier.verifyAppMessageUpdateSignature(
                  appMessage.type, messageVersion, appSpecFormatted, messageTimestamp,
                  appMessage.signature, prevSpecsForVerification.owner, daemonHeight, prevSpecsForVerification,
                );
              } catch (sigError) {
                // Before height 2000000, owner-change races were accepted by the
                // network (re-verification not deployed until v8.10.0, well after
                // the last known race at h=1880981).
                if (height >= 2000000) throw sigError;
                const oldOwner = prevOwnerMap.get(appSpecFormatted.name);
                if (oldOwner && oldOwner !== prevSpecsForVerification.owner) {
                  await messageVerifier.verifyAppMessageUpdateSignature(
                    appMessage.type, messageVersion, appSpecFormatted, messageTimestamp,
                    appMessage.signature, oldOwner, daemonHeight, prevSpecsForVerification,
                  );
                } else {
                  throw sigError;
                }
              }
              const currentOwner = prevSpecs.owner;
              if (currentOwner && appSpecFormatted.owner !== currentOwner) {
                prevOwnerMap.set(appSpecFormatted.name, currentOwner);
              }
            }

            // Verified — add to batch and update map for subsequent messages
            verified.set(appMessage.hash, permMsg);
            if (appSpecDecrypted) decryptedSpecs.set(appSpecFormatted.name, appMessage.hash, appSpecDecrypted);
            if (!prevSpecsMap.has(appSpecFormatted.name)) prevSpecsMap.set(appSpecFormatted.name, []);
            // kept sorted, as findPrevSpec searches it: a gap filled late lands mid-list, not at its end
            const prevList = prevSpecsMap.get(appSpecFormatted.name);
            const at = prevList.indexOf(findPrevSpec(prevList, height, messageTimestamp)) + 1;
            prevList.splice(at, 0, permMsg);

          } catch (error) {
            failed += 1;
            if (failed <= 10) log.warn(`processMessages verify failed: ${appMessage.hash} - ${error.message}`);
          }
        }
      }
      await forEachLimited([...messagesByApp.values()], VERIFY_CONCURRENCY, verifyAppMessages);

      const permInserts = newMessages.filter((m) => verified.has(m.hash)).map((m) => verified.get(m.hash));
      let hashMarkOps = permInserts.map((permMsg) => ({
        updateOne: { filter: { hash: permMsg.hash }, update: { $set: { message: true, messageNotFound: false } } },
      }));

      // 5. Batch insert permanent messages (ordered so insertedCount is deterministic on failure)
      let inserted = 0;
      if (permInserts.length > 0) {
        inserted = permInserts.length;
        await appsGlobalDb.collection(globalAppsMessages).insertMany(permInserts, { ordered: true })
          .catch((err) => {
            inserted = err.result?.insertedCount ?? 0;
            hashMarkOps = hashMarkOps.slice(0, inserted);
            log.error(`processMessages insertMany: ${inserted}/${permInserts.length} inserted — ${err.message}`);
          });
        if (inserted > 0) registryWritten();
        processed += inserted;
      }

      // The registry rows of the apps whose messages were stored, before their hashes are
      // marked. A registry not built yet is built in full from every stored message before
      // the node is ready (appDatabase), so only a built one is kept current here. Rows not
      // written leave the hashes unmarked, and the next retry finds the messages stored and
      // writes the rows (alignStoredMessagesWithPayments).
      if (inserted > 0 && globalState.appDatabase.ready) {
        const apps = [...new Set(permInserts.slice(0, inserted).map((message) => message.appSpecifications.name))];
        try {
          await messageVerifier.storeGoverningAppSpecifications(apps);
        } catch (err) {
          log.error(`processMessages registry rows: ${err.message}`);
          hashMarkOps = [];
        }
      }

      // 6. Batch mark hashes
      if (hashMarkOps.length > 0) {
        await daemonDb.collection(appsHashesCollection).bulkWrite(hashMarkOps, { ordered: false })
          .catch((err) => log.error(`processMessages hashMark: ${err.message}`));
      }

      log.info(`syncMissingHashes - ${processed} processed, ${skipped} skipped, ${failed} failed of ${filtered.length}`);
      if (onProgress) onProgress({ processed, skipped, total: filtered.length });
    }
    return { processed, skipped, total: filtered.length };
  });
}

/**
 * Poll until responses settle or timeout. Responses arrive asynchronously
 * via gossip — we detect resolution by checking getMissingHashes() count.
 * @param {number} previousCount - Missing count before this round
 * @param {number} maxWaitMs - Maximum time to wait
 * @param {boolean} force - Pass to getMissingHashes
 * @returns {Promise<Array>} Remaining missing hashes
 */
async function waitForResolution(pendingHashes, maxWaitMs, force, currentHeight) {
  const deadline = Date.now() + maxWaitMs;
  let lastActivityAt = Date.now();

  const handler = (hash) => { if (pendingHashes.has(hash)) lastActivityAt = Date.now(); };
  appSyncEvents.on(EVENTS.HASH_RESPONSE_RECEIVED, handler);

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      await serviceHelper.delay(1000);
      const current = await getMissingHashes({ force, currentHeight });
      if (current.length === 0) return [];
      if (Date.now() - lastActivityAt >= SETTLE_TIME_MS) return current;
      if (Date.now() >= deadline) return current;
    }
  } finally {
    appSyncEvents.removeListener(EVENTS.HASH_RESPONSE_RECEIVED, handler);
  }
}

/**
 * Pick N random peers that haven't been tried yet.
 * @param {object} peerManager
 * @param {number} count
 * @param {object} [options]
 * @param {Set} [options.excludeKeys] - Peer keys already tried
 * @param {string[]} [options.excludeSources] - Peer sources to exclude (e.g. ['deterministic'])
 * @returns {Array} Array of peer objects
 */
function pickRandomPeers(peerManager, count, options = {}) {
  const { excludeKeys = new Set(), excludeSources = [] } = options;
  const candidates = [];
  for (const peer of peerManager.allValues()) {
    if (excludeKeys.has(peer.key)) continue;
    if (excludeSources.length && excludeSources.includes(peer.source)) continue;
    candidates.push(peer);
  }
  // Shuffle
  for (let i = candidates.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  return candidates.slice(0, count);
}

/**
 * Sign a fluxapprequest v2 message once and send to all peers.
 * @param {Array<string>} hashes - Hashes to request
 * @param {Array<object>} peers - Peer sockets to send to
 */
/**
 * The nodes already asked for every one of `hashes`.
 * @param {string[]} hashes
 * @returns {string[]} Their keys.
 */
function askedForAll(hashes) {
  const [first, ...rest] = hashes;
  return [...(askedFor.get(first) ?? [])].filter((key) => rest.every((hash) => askedFor.get(hash)?.has(key)));
}

/**
 * Ask each peer for the messages of the hashes it was not asked for yet.
 * @param {string[]} hashes
 * @param {FluxPeerSocket[]} peers
 * @returns {Promise<Array<{peer: FluxPeerSocket, hashes: string[]}>>} The peers the whole
 *   request was sent to on a live connection, each with what it was asked for.
 */
async function requestHashes(hashes, peers) {
  const asks = peers.map((peer) => ({ peer, hashes: hashes.filter((hash) => !askedFor.get(hash)?.has(peer.key)) }));
  // One signed request serves every peer asked for all of them.
  const inFull = asks.filter((ask) => ask.hashes.length === hashes.length);
  const inPart = asks.filter((ask) => ask.hashes.length && ask.hashes.length < hashes.length).map((ask) => [ask]);
  const sent = new Set(asks.filter((ask) => ask.hashes.length));
  for (const group of [inFull, ...inPart]) {
    if (!group.length) continue;
    const wanted = group[0].hashes;
    for (let offset = 0; offset < wanted.length; offset += 500) {
      // eslint-disable-next-line no-await-in-loop
      const signed = await serialiseAndSignFluxBroadcast({ type: 'fluxapprequest', version: 2, hashes: wanted.slice(offset, offset + 500) });
      group.forEach((ask) => { if (!signed || !ask.peer.send(signed)) sent.delete(ask); });
    }
  }
  return [...sent];
}

/**
 * Record the nodes asked, once the wait for their answers is over: those whose connection
 * lasted it. One that closed may never have read the question.
 * @param {Array<{peer: FluxPeerSocket, hashes: string[]}>} asks From requestHashes.
 * @param {Set<string>} askedNow Given each hash a node was newly asked for.
 */
function recordAsked(asks, askedNow) {
  asks.filter(({ peer }) => peer.isAlive).forEach(({ peer, hashes }) => hashes.forEach((hash) => {
    if (!askedFor.has(hash)) askedFor.set(hash, new Set());
    askedFor.get(hash).add(peer.key);
    askedNow.add(hash);
  }));
}

/**
 * Pick random IPs from the deterministic node list, excluding connected peers.
 * @param {number} count
 * @param {string[]} exclude Socket addresses not to pick.
 * @returns {Promise<string[]>} Array of ip:port strings
 */
async function pickEphemeralTargets(count, exclude) {
  const nodeList = await fluxCommunicationUtils.deterministicFluxList();
  const localSocketAddress = await fluxNetworkHelper.getLocalSocketAddress();
  if (!localSocketAddress) return [];
  const connectedKeys = new Set(exclude);
  for (const peer of peerManager.allValues()) {
    connectedKeys.add(peer.key);
  }
  const candidates = [];
  for (const node of nodeList) {
    if (!node.ip) continue;
    const key = normalizeSocketAddress(node.ip);
    if (connectedKeys.has(key)) continue;
    if (key === localSocketAddress) continue;
    candidates.push(key);
  }
  for (let i = candidates.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  return candidates.slice(0, count);
}

/**
 * Open ephemeral connections to random nodes, request hashes, wait for
 * responses, then close all connections.
 * @param {string[]} hashes - Hashes to request
 * @param {boolean} force - Pass to getMissingHashes
 * @param {number} currentHeight
 * @param {Set<string>} askedNow - Given each hash a node was newly asked for.
 * @returns {Promise<Array>} Remaining missing hashes
 */
async function ephemeralHashRound(hashes, force, currentHeight, askedNow) {
  const targets = await pickEphemeralTargets(EPHEMERAL_PEERS_COUNT, askedForAll(hashes));
  if (targets.length === 0) {
    log.info('syncMissingHashes - No ephemeral targets available');
    return getMissingHashes({ force, currentHeight });
  }

  log.info(`syncMissingHashes - Ephemeral round: attempting ${targets.length} connections: ${targets.join(', ')}`);
  const connections = await Promise.all(targets.map((t) => openEphemeralConnection(t)));
  const peers = connections.filter(Boolean);
  if (peers.length === 0) {
    log.info(`syncMissingHashes - All ${targets.length} ephemeral connections failed`);
    return getMissingHashes({ force, currentHeight });
  }

  const peerKeys = peers.map((p) => p.key).join(', ');
  log.info(`syncMissingHashes - Ephemeral round: requesting ${hashes.length} hashes from ${peers.length} peers: ${peerKeys}`);

  try {
    const asks = await requestHashes(hashes, peers);

    const maxWait = hashes.length * RESPONSE_TIME_PER_HASH_MS + BUFFER_MS;
    const requested = new Set(hashes);
    const remaining = await waitForResolution(requested, maxWait, force, currentHeight);
    recordAsked(asks, askedNow);
    fluxEventBus.publish('hashSync:ephemeralRound', {
      asked: peers.map((p) => p.key),
      requested: requested.size,
      unresolved: remaining.filter((record) => requested.has(record.hash)).length,
    });

    return remaining;
  } finally {
    for (const peer of peers) {
      try { peer.close(CLOSE_CODES.EPHEMERAL_DONE, 'done'); } catch (_e) { /* noop */ }
    }
  }
}

/**
 * Whether an app message is missing that is due to be looked for. Each record holds the
 * height its hash is next due at, so this is the whole of the schedule.
 * @param {number} currentHeight
 * @returns {Promise<boolean>}
 */
async function hashesDue(currentHeight) {
  const due = await getMissingHashes({ currentHeight });
  // Nobody is still being asked for anything.
  if (!due.length) {
    askedFor.clear();
    keepBulkFetchesFor(new Set());
  }
  return due.length > 0;
}

async function syncMissingHashes(options = {}) {
  const { maxConcurrentPeers = 3, onProgress = null, force = false, currentHeight = 0 } = options;

  if (syncRunning) {
    log.info('syncMissingHashes - Already running, skipping');
    return { resolved: 0, missing: 0, unreachable: 0 };
  }

  syncRunning = true;
  try {
    if (!leftStageDiscarded) {
      leftStageDiscarded = await MessageStage.discardLeft().then(() => true, (error) => {
        log.error(`syncMissingHashes - What a stopped run left staged was not removed: ${error.message}`);
        return false;
      });
    }
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.HASHSYNC_BEFORE_SELECT);
    const db = dbHelper.databaseConnection();
    const daemonDb = db.db(config.database.daemon.database);

    let missingHashes = await getMissingHashes({ force, currentHeight });
    log.info(`syncMissingHashes - Found ${missingHashes.length} missing hashes`);

    if (missingHashes.length === 0) {
      return { resolved: 0, missing: 0, unreachable: 0 };
    }

    // Check local permanent messages before fetching from peers
    const appsGlobalDb = db.db(config.database.appsglobal.database);
    const CHUNK_SIZE = 10000;
    let localResolved = 0;
    for (let i = 0; i < missingHashes.length; i += CHUNK_SIZE) {
      const chunk = missingHashes.slice(i, i + CHUNK_SIZE);
      const hashValues = chunk.map((h) => h.hash);
      // eslint-disable-next-line no-await-in-loop
      const found = await dbHelper.findInDatabase(appsGlobalDb, globalAppsMessages, { hash: { $in: hashValues } }, { projection: { _id: 0, hash: 1 } });
      if (found.length > 0) {
        // The stored message follows this node's payment record.
        const foundHashes = new Set(found.map((m) => m.hash));
        // eslint-disable-next-line no-await-in-loop
        await messageVerifier.alignStoredMessagesWithPayments(chunk.filter((record) => foundHashes.has(record.hash)));
        const ops = found.map((m) => ({ updateOne: { filter: { hash: m.hash }, update: { $set: { message: true, messageNotFound: false } } } }));
        // eslint-disable-next-line no-await-in-loop
        await daemonDb.collection(appsHashesCollection).bulkWrite(ops, { ordered: false });
        localResolved += found.length;
      }
    }
    // A message this node holds unpromoted is promoted from that copy, as a block's scan
    // promotes it; a peer's copy of a message already held is not taken (messageStore).
    let poolResolved = 0;
    for (let i = 0; i < missingHashes.length; i += CHUNK_SIZE) {
      const chunk = missingHashes.slice(i, i + CHUNK_SIZE);
      // eslint-disable-next-line no-await-in-loop
      const held = await dbHelper.findInDatabase(appsGlobalDb, globalAppsTempMessages, { hash: { $in: chunk.map((h) => h.hash) } }, { projection: { _id: 0, hash: 1 } });
      const heldHashes = new Set(held.map((m) => m.hash));
      // eslint-disable-next-line no-restricted-syntax
      for (const record of chunk.filter((r) => heldHashes.has(r.hash))) {
        // eslint-disable-next-line no-await-in-loop
        if (await messageVerifier.checkAndRequestApp(record.hash, record.txid, record.height, record.value, 2)) poolResolved += 1;
      }
    }
    if (localResolved > 0 || poolResolved > 0) {
      log.info(`syncMissingHashes - Resolved ${localResolved} hashes from local permanent messages, ${poolResolved} from unpromoted ones`);
      localResolved += poolResolved;
      missingHashes = await getMissingHashes({ force, currentHeight });
    }

    if (missingHashes.length === 0) {
      return { resolved: localResolved, missing: 0, unreachable: 0 };
    }

    const initialCount = missingHashes.length;
    let resolved = localResolved;
    // The hashes this search looked for, and those it asked a node for that was not asked before.
    const searched = new Set();
    const askedNow = new Set();

    // Bulk fetch for large gaps. A check an operator asks for reads every peer's log again.
    const bulkPeers = missingHashes.length > BULK_FETCH_OVER && (force || currentHeight >= bulkFetchDueAt)
      ? pickRandomPeers(peerManager, maxConcurrentPeers, {
        excludeKeys: force ? new Set() : peersNotWorthReading(missingHashes),
        excludeSources: ['deterministic'],
      }) : [];
    if (bulkPeers.length > 0) {
      const peerKeys = bulkPeers.map((p) => p.key).join(', ');
      log.info(`syncMissingHashes - ${missingHashes.length} missing, using bulk fetch from ${bulkPeers.length} peers: ${peerKeys}`);

      // A hash paid more than once is placed by its first payment, as the scan records it first.
      const missing = new Map();
      for (const record of missingHashes) {
        if (!missing.has(record.hash)) missing.set(record.hash, record);
      }
      let finished = false;
      try {
        const stats = await bulkFetch(bulkPeers, missing, onProgress);
        resolved += stats.processed;
        ({ finished } = stats);
      } finally {
        scheduleBulkFetch(finished, currentHeight);
      }

      missingHashes = await getMissingHashes({ force, currentHeight });
    }

    // Targeted fetch via fluxapprequest v2 (capped at 500 per request)
    if (missingHashes.length > 0) {
      log.info(`syncMissingHashes - ${missingHashes.length} missing, requesting from peers`);
      const triedPeers = new Set();

      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        if (missingHashes.length === 0) break;

        const allHashes = missingHashes.map((h) => h.hash);
        allHashes.forEach((hash) => searched.add(hash));
        const peers = pickRandomPeers(peerManager, PEERS_PER_ROUND, {
          excludeKeys: new Set([...triedPeers, ...askedForAll(allHashes)]),
          excludeSources: ['deterministic'],
        });
        if (peers.length === 0) {
          log.info(`syncMissingHashes - No more untried peers available`);
          break;
        }

        for (const peer of peers) {
          triedPeers.add(peer.key);
        }

        log.info(`syncMissingHashes - Round ${round + 1}: requesting ${allHashes.length} hashes from ${peers.length} peers: ${peers.map((p) => p.key).join(', ')}`);
        // eslint-disable-next-line no-await-in-loop
        const asks = await requestHashes(allHashes, peers);

        const maxWait = allHashes.length * RESPONSE_TIME_PER_HASH_MS + BUFFER_MS;
        const beforeCount = missingHashes.length;
        missingHashes = await waitForResolution(new Set(allHashes), maxWait, force, currentHeight);
        recordAsked(asks, askedNow);
        const resolvedThisRound = beforeCount - missingHashes.length;
        resolved += resolvedThisRound;

        log.info(`syncMissingHashes - Round ${round + 1}: resolved ${resolvedThisRound}, ${missingHashes.length} remaining`);
        if (onProgress) onProgress({ resolved, missing: missingHashes.length });
      }
    }

    // Ephemeral round: connect to random nodes outside our peer pool
    if (missingHashes.length > 0) {
      const beforeEphemeral = missingHashes.length;
      const hashes = missingHashes.map((h) => h.hash);
      hashes.forEach((hash) => searched.add(hash));
      missingHashes = await ephemeralHashRound(hashes, force, currentHeight, askedNow);
      const resolvedEphemeral = beforeEphemeral - missingHashes.length;
      resolved += resolvedEphemeral;
      log.info(`syncMissingHashes - Ephemeral round: resolved ${resolvedEphemeral}, ${missingHashes.length} remaining`);
    }

    // When each hash this search looked for is due again. One that went missing meanwhile
    // was asked of nobody: it stays due, and the next block's search looks for it.
    const finalMissing = (await getMissingHashes({ force: false, currentHeight })).filter(({ hash }) => searched.has(hash));

    // A hash whose message this node already stores waits on no peer: the next pass
    // writes its registry row from the stored copy, so it is neither backed off nor
    // given up on.
    const stored = new Set();
    for (let i = 0; i < finalMissing.length; i += CHUNK_SIZE) {
      const hashValues = finalMissing.slice(i, i + CHUNK_SIZE).map((h) => h.hash);
      // eslint-disable-next-line no-await-in-loop
      const found = await dbHelper.findInDatabase(appsGlobalDb, globalAppsMessages, { hash: { $in: hashValues } }, { projection: { _id: 0, hash: 1 } });
      found.forEach((m) => stored.add(m.hash));
    }

    let unreachable = 0;
    const backoffOps = [];
    const decisions = [];
    const stillAsking = new Set();
    const dueNextBlock = new Set();
    for (const hashDoc of finalMissing) {
      if (stored.has(hashDoc.hash)) continue;
      // A hash is looked for for HASH_EXPIRY_BLOCKS from this node's first look,
      // not from its payment: a node that records an old payment has not been
      // looking for it since.
      const retryFromHeight = hashDoc.retryFromHeight ?? currentHeight;
      if (currentHeight - retryFromHeight > HASH_EXPIRY_BLOCKS) {
        // eslint-disable-next-line no-await-in-loop
        await messageVerifier.appHashHasMessageNotFound(hashDoc.hash);
        unreachable += 1;
      } else {
        const asked = [...(askedFor.get(hashDoc.hash) ?? [])];
        const counted = asked.length >= REACHED_BEFORE_BACKOFF;
        const attempts = (hashDoc.syncAttempts ?? 0) + (counted ? 1 : 0);
        const nextRetry = counted
          ? currentHeight + HASH_RETRY_BACKOFF[Math.min(attempts, HASH_RETRY_BACKOFF.length - 1)]
          : currentHeight + 1;
        // With nobody left to ask who was not asked, the next search asks them all again.
        if (!counted && askedNow.has(hashDoc.hash)) stillAsking.add(hashDoc.hash);
        if (!counted) dueNextBlock.add(hashDoc.hash);
        decisions.push({
          hash: hashDoc.hash, asked, counted, nextRetryHeight: nextRetry,
        });
        backoffOps.push({
          updateOne: {
            filter: { hash: hashDoc.hash },
            update: { $set: { syncAttempts: attempts, nextRetryHeight: nextRetry, retryFromHeight } },
          },
        });
      }
    }
    // Who was asked is kept only for a hash the next block's search goes on asking for.
    [...askedFor.keys()].filter((hash) => !stillAsking.has(hash)).forEach((hash) => askedFor.delete(hash));
    keepBulkFetchesFor(dueNextBlock);
    if (backoffOps.length > 0) {
      fluxEventBus.publish('hashSync:backoff', { height: currentHeight, decisions });
      await daemonDb.collection(appsHashesCollection).bulkWrite(backoffOps, { ordered: false })
        .catch((err) => log.error(`syncMissingHashes backoff update: ${err.message}`));
    }

    const remaining = finalMissing.length - unreachable;
    log.info(`syncMissingHashes - Complete: ${resolved}/${initialCount} resolved, ${remaining} missing (${backoffOps.length} backed off), ${unreachable} unreachable`);
    return { resolved, missing: remaining, unreachable };
  } finally {
    syncRunning = false;
  }
}

async function triggerAppHashesCheckAPI(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
      return;
    }
    appSyncEvents.emit(EVENTS.HASH_CHECK_REQUESTED);
    const resultsResponse = messageHelper.createSuccessMessage('Sync on missing application messages queued');
    res.json(resultsResponse);
  } catch (error) {
    log.error(error);
    const errMessage = messageHelper.createErrorMessage(error.message, error.name, error.code);
    res.json(errMessage);
  }
}

async function resetHashSyncForUpgrade(currentHeight) {
  const db = dbHelper.databaseConnection();
  const database = db.db(config.database.daemon.database);

  // Hashes already seen by the new retry system — one retry with new code
  const existingResult = await database.collection(appsHashesCollection).updateMany(
    { message: false, retryFromHeight: { $exists: true } },
    { $set: { messageNotFound: false, nextRetryHeight: currentHeight } },
  );

  // Hashes never seen by the new retry system — full fresh start with 1-year window
  const newResult = await database.collection(appsHashesCollection).updateMany(
    { message: false, retryFromHeight: { $exists: false } },
    { $set: { messageNotFound: false, syncAttempts: 0, nextRetryHeight: currentHeight, retryFromHeight: currentHeight } },
  );

  return existingResult.modifiedCount + newResult.modifiedCount;
}

module.exports = {
  findPrevSpec,
  syncMissingHashes,
  hashesDue,
  getMissingHashes,
  resetHashSyncForUpgrade,
  triggerAppHashesCheckAPI,
};
