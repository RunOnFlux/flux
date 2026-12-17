const config = require('config');
const crypto = require('crypto');
const log = require('../lib/log');
const dbHelper = require('./dbHelper');
const fluxCommunicationMessagesSender = require('./fluxCommunicationMessagesSender');
const networkStateService = require('./networkStateService');
const setReconciler = require('./appMessaging/setReconciler');
const fluxEventBus = require('./utils/fluxEventBus');
const { peerManager } = require('./utils/peerState');
const { PeerRequests } = require('./utils/peerRequests');

// Keeps each declared set of signed messages the same on every node that claims the
// set's capability. When two such nodes connect, each asks the other for its set's
// bucket digests and pulls the buckets that differ; what arrives is verified and merged
// by the set's own rules. A node whose set a round changed tells its other capable peers
// its new root, and each whose root differs pulls from it, so a member learned through a
// round reaches the whole mesh without a reconnection. Nothing runs on a timer, and no
// set gates readiness.
//
// A set declares what is particular to it (declare); everything on the wire, the
// rounds, and which peers are asked belongs here.

const TYPE = Object.freeze({
  INDEX_REQUEST: 'fluxsetindexrequest',
  INDEX: 'fluxsetindex',
  REQUEST: 'fluxsetrequest',
  SYNC: 'fluxsetsync',
  CHANGED: 'fluxsetchanged',
});

const MERGE = Object.freeze({
  // A member is replaced by a copy with a higher version.
  LATEST_WINS: 'latestWins',
  // Members never change; one this node lacks is added.
  UNION: 'union',
});

const BUCKETS = setReconciler.DEFAULT_BUCKETS;
const DIGEST = /^[0-9a-f]{64}$/;

const sets = new Map();

/**
 * The digest of a whole set: a converged pair compares this and nothing else.
 * @param {string[]} digests The set's bucket digests.
 * @returns {string} hex
 */
function rootOf(digests) {
  return crypto.createHash('sha256').update(digests.join('')).digest('hex');
}

/**
 * A set held in one MongoDB collection, one document per member:
 * `{ _id: identity, bucket, version, message, ...fields(message) }`.
 * @param {object} options
 * @param {string} options.collection In the appsglobal database.
 * @param {function(object): object} [options.fields] Further fields to store, for the set's own queries.
 * @returns {object} A store, as declare takes it.
 */
function mongoStore({ collection, fields = () => ({}) }) {
  const handle = () => dbHelper.databaseConnection().db(config.database.appsglobal.database).collection(collection);
  // Cleared by every write, so a peer asking again between writes costs one read.
  let digestsHeld = null;

  return {
    collection: handle,

    async digests() {
      if (digestsHeld) return digestsHeld;
      const members = await handle().find({}, { projection: { _id: 1, version: 1 } }).toArray();
      digestsHeld = setReconciler.bucketDigests(members, { identityOf: (m) => m._id, versionOf: (m) => m.version });
      return digestsHeld;
    },

    async bucket(index) {
      const members = await handle().find({ bucket: index }, { projection: { _id: 0, message: 1 } }).toArray();
      return members.map((m) => m.message);
    },

    async versions(identities) {
      if (!identities.length) return new Map();
      const members = await handle().find({ _id: { $in: identities } }, { projection: { _id: 1, version: 1 } }).toArray();
      return new Map(members.map((m) => [m._id, m.version]));
    },

    async get(identity) {
      return handle().findOne({ _id: identity });
    },

    /**
     * @returns {Promise<boolean>} Whether the message is now the member held for its identity.
     */
    async apply(message, identity, version, merge) {
      const document = {
        bucket: setReconciler.bucketOf(identity), version, message, ...fields(message),
      };
      let stored;
      try {
        if (merge === MERGE.UNION) {
          const result = await handle().updateOne({ _id: identity }, { $setOnInsert: document }, { upsert: true });
          stored = result.upsertedCount > 0;
        } else {
          const result = await handle().updateOne({ _id: identity, version: { $lt: version } }, { $set: document }, { upsert: true });
          stored = result.upsertedCount + result.modifiedCount > 0;
        }
      } catch (error) {
        // The upsert of a member already held at an equal or higher version.
        if (error.code !== 11000) throw error;
        stored = false;
      }
      if (stored) digestsHeld = null;
      return stored;
    },

    async identities() {
      const members = await handle().find({}, { projection: { _id: 1 } }).toArray();
      return members.map((m) => m._id);
    },

    async remove(identities) {
      if (!identities.length) return 0;
      const result = await handle().deleteMany({ _id: { $in: identities } });
      if (result.deletedCount) digestsHeld = null;
      return result.deletedCount;
    },
  };
}

/**
 * Declare a set.
 * @param {object} declaration
 * @param {string} declaration.name Carried in every message of the set's sync.
 * @param {string} declaration.capability The peer capability of the nodes that hold and serve the set.
 * @param {string} declaration.merge One of MERGE.
 * @param {function(object): Promise<string|null>} declaration.identify The identity of a message
 *   as this node's node list places it, null for one it cannot place.
 * @param {function(object): number} declaration.versionOf What orders two copies of one member.
 * @param {function(object[]): Promise<boolean[]>} declaration.verify Whether each message is one
 *   this node would take from live gossip, judged against its own node list.
 * @param {object} declaration.store A store, as mongoStore makes one.
 */
function declare({
  name, capability, merge, identify, versionOf, verify, store,
}) {
  if (sets.has(name)) throw new Error(`setSync: ${name} is declared twice`);
  if (!Object.values(MERGE).includes(merge)) throw new Error(`setSync: ${name} declares no merge`);
  sets.set(name, {
    name,
    capability,
    merge,
    identify,
    versionOf,
    verify,
    store,
    queue: [],
    running: false,
    requests: new PeerRequests(),
    answers: new Map(),
    streams: new Map(),
    serving: new Set(),
  });
}

/**
 * Store a message this node holds as verified, by its set's merge.
 * @param {string} name The set.
 * @param {object} message A signed broadcast, as a node holds it.
 * @param {string} identity
 * @returns {Promise<boolean>} Whether it is now the member held for its identity.
 */
async function offer(name, message, identity) {
  const set = sets.get(name);
  if (!set) throw new Error(`setSync: no set ${name}`);
  return set.store.apply(message, identity, set.versionOf(message), set.merge);
}

/**
 * Takes what a peer sent: messages this node already holds at the same or a later
 * version are dropped before any signature is checked.
 * @returns {Promise<number>} How many were stored.
 */
async function take(set, messages) {
  const candidates = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const message of messages) {
    // eslint-disable-next-line no-await-in-loop
    const identity = await set.identify(message);
    if (identity) candidates.push({ message, identity, version: set.versionOf(message) });
  }
  const held = await set.store.versions(candidates.map((c) => c.identity));
  const wanted = candidates.filter((c) => (set.merge === MERGE.UNION
    ? !held.has(c.identity)
    : !(held.has(c.identity) && held.get(c.identity) >= c.version)));
  if (!wanted.length) return 0;
  const verdicts = await set.verify(wanted.map((c) => c.message));
  let stored = 0;
  for (let i = 0; i < wanted.length; i += 1) {
    if (verdicts[i]) {
      const c = wanted[i];
      // eslint-disable-next-line no-await-in-loop
      if (await set.store.apply(c.message, c.identity, c.version, set.merge)) stored += 1;
    }
  }
  return stored;
}

/**
 * Put one question to a peer and wait for its answer, its connection ending, or the
 * answer timeout.
 * @returns {Promise<{outcome: string, id: string, answer: *}>}
 */
async function ask(set, peer, data, onOpen = () => {}) {
  const request = set.requests.open(peer.key, {
    channel: peer.connectionId ?? null,
    timeoutMs: config.fluxapps.setSyncAnswerTimeoutMs,
    onTimeout: (key, id) => set.requests.settle(key, 'timeout', { id }),
  });
  onOpen(request.id);
  await fluxCommunicationMessagesSender.sendSignedMessage({
    ...data, version: 1, set: set.name, correlationId: request.id,
  }, peer);
  const outcome = await request.settled;
  const answer = set.answers.get(request.id);
  set.answers.delete(request.id);
  set.requests.discard(peer.key);
  return { outcome, id: request.id, answer };
}

/**
 * One round with one peer: compare roots, then bucket digests, then pull the buckets
 * that differ.
 * @returns {Promise<{outcome: string, stored: number}>}
 */
async function reconcileWith(set, peerKey) {
  const peer = peerManager.get(peerKey);
  if (!peer) return { outcome: 'gone', stored: 0 };
  // Only a listed node answers: an ask is refused unless a listed node signed it, and a
  // process that is not a node cannot serve the set.
  if (!await networkStateService.getFluxnodeBySocketAddress(peerKey)) return { outcome: 'notListed', stored: 0 };

  const local = await set.store.digests();
  const index = await ask(set, peer, { type: TYPE.INDEX_REQUEST, root: rootOf(local) });
  if (index.outcome !== 'answered') return { outcome: index.outcome, stored: 0 };
  if (index.answer.match) return { outcome: 'matched', stored: 0 };

  const differing = setReconciler.differingBuckets(local, index.answer.digests);
  if (!differing.length) return { outcome: 'matched', stored: 0 };

  const live = peerManager.get(peerKey);
  if (!live) return { outcome: 'gone', stored: 0 };
  const stream = {
    peerKey, received: new Set(), last: null, stored: 0, work: Promise.resolve(),
  };
  const pulled = await ask(set, live, { type: TYPE.REQUEST, buckets: differing }, (id) => set.streams.set(id, stream));
  set.streams.delete(pulled.id);
  // What is still being stored finishes before the next round reads the digests.
  await stream.work;
  return { outcome: pulled.outcome === 'answered' ? 'pulled' : pulled.outcome, stored: stream.stored };
}

/**
 * Tell the capable peers other than `source` this node's set changed, by its new root.
 */
async function announceChanged(set, source) {
  const root = rootOf(await set.store.digests());
  const peers = peerManager.getCapablePeers(set.capability).filter((peer) => peer.key !== source);
  await Promise.all(peers.map((peer) => fluxCommunicationMessagesSender.sendSignedMessage({
    type: TYPE.CHANGED, version: 1, set: set.name, root,
  }, peer)));
}

async function drain(set) {
  if (set.running) return;
  set.running = true;
  try {
    while (set.queue.length) {
      const peerKey = set.queue.shift();
      try {
        // Rounds run one at a time, so each reads digests that hold what the last one pulled.
        // eslint-disable-next-line no-await-in-loop
        const { outcome, stored } = await reconcileWith(set, peerKey);
        fluxEventBus.publish('setSync:round', {
          set: set.name, peer: peerKey, outcome, stored,
        });
        if (stored) {
          log.info(`setSync - ${set.name}: stored ${stored} from ${peerKey}`);
          // eslint-disable-next-line no-await-in-loop
          await announceChanged(set, peerKey);
        }
      } catch (error) {
        log.error(`setSync - ${set.name} round with ${peerKey}: ${error.message}`);
      }
    }
  } finally {
    set.running = false;
  }
}

function enqueue(set, peerKey) {
  const peer = peerManager.get(peerKey);
  if (!peer || !peer.remoteCapabilities.has(set.capability)) return;
  if (set.queue.includes(peerKey)) return;
  set.queue.push(peerKey);
  drain(set);
}

/**
 * A peer connected: every set it claims is reconciled with it.
 * @param {string} peerKey ip:port
 */
function peerConnected(peerKey) {
  sets.forEach((set) => enqueue(set, peerKey));
}

/**
 * fluxsetchanged: a peer's set changed. A round with it is queued unless this node's
 * root already matches.
 * @param {object} msgObj
 * @param {object} peer
 */
async function handleChanged(msgObj, peer) {
  const data = msgObj.data ?? {};
  const set = sets.get(data.set);
  if (!set || data.version !== 1 || typeof data.root !== 'string') return;
  try {
    if (data.root === rootOf(await set.store.digests())) return;
    enqueue(set, peer.key);
  } catch (error) {
    log.error(`setSync - ${set.name} change from ${peer.key}: ${error.message}`);
  }
}

/**
 * A peer's connection ended: a question put on it will not be answered.
 * @param {string} peerKey ip:port
 * @param {number} [connectionId] The connection that ended.
 */
function peerDisconnected(peerKey, connectionId) {
  sets.forEach((set) => {
    set.queue = set.queue.filter((key) => key !== peerKey);
    set.requests.settle(peerKey, 'gone', connectionId === undefined ? {} : { channel: connectionId });
  });
}

/**
 * fluxsetindexrequest: answer with a match, or with every bucket digest.
 * @param {object} msgObj
 * @param {object} peer
 */
async function handleIndexRequest(msgObj, peer) {
  const data = msgObj.data ?? {};
  const set = sets.get(data.set);
  if (!set || data.version !== 1 || typeof data.correlationId !== 'string' || typeof data.root !== 'string') return;
  if (set.serving.has(peer.key)) return;
  set.serving.add(peer.key);
  try {
    const digests = await set.store.digests();
    const answer = data.root === rootOf(digests) ? { match: true } : { digests };
    await fluxCommunicationMessagesSender.sendSignedMessage({
      type: TYPE.INDEX, version: 1, set: set.name, correlationId: data.correlationId, ...answer,
    }, peer, { awaitDrain: true });
  } catch (error) {
    log.error(`setSync - answering ${set.name} index to ${peer.key}: ${error.message}`);
  } finally {
    set.serving.delete(peer.key);
  }
}

function validBuckets(buckets) {
  return Array.isArray(buckets) && buckets.length > 0 && buckets.length <= BUCKETS
    && buckets.every((b) => Number.isInteger(b) && b >= 0 && b < BUCKETS)
    && new Set(buckets).size === buckets.length;
}

/**
 * fluxsetrequest: stream the members of the buckets asked for, in numbered batches.
 * @param {object} msgObj
 * @param {object} peer
 */
async function handleRequest(msgObj, peer) {
  const data = msgObj.data ?? {};
  const set = sets.get(data.set);
  if (!set || data.version !== 1 || typeof data.correlationId !== 'string' || !validBuckets(data.buckets)) return;
  if (set.serving.has(peer.key)) return;
  set.serving.add(peer.key);
  try {
    let seq = 0;
    const answer = fluxCommunicationMessagesSender.syncAnswerBatches(peer, (messages, done) => {
      const batch = seq;
      seq += 1;
      return fluxCommunicationMessagesSender.sendSignedMessage({
        type: TYPE.SYNC, version: 1, set: set.name, correlationId: data.correlationId, seq: batch, messages, done,
      }, peer, { awaitDrain: true });
    }, `setSync ${set.name}`);
    // eslint-disable-next-line no-restricted-syntax
    for (const bucket of data.buckets) {
      // eslint-disable-next-line no-await-in-loop
      const members = await set.store.bucket(bucket);
      // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
      for (const member of members) await answer.add(member);
    }
    await answer.finish();
  } catch (error) {
    log.error(`setSync - answering ${set.name} buckets to ${peer.key}: ${error.message}`);
  } finally {
    set.serving.delete(peer.key);
  }
}

/**
 * fluxsetindex: the answer to this node's index request.
 * @param {object} msgObj
 * @param {object} peer
 */
function handleIndex(msgObj, peer) {
  const data = msgObj.data ?? {};
  const set = sets.get(data.set);
  if (!set || data.version !== 1 || typeof data.correlationId !== 'string') return;
  let answer;
  if (data.match === true) answer = { match: true };
  else if (Array.isArray(data.digests) && data.digests.length === BUCKETS && data.digests.every((d) => DIGEST.test(d))) answer = { digests: data.digests };
  else return;
  set.answers.set(data.correlationId, answer);
  const settled = set.requests.settle(peer.key, 'answered', { id: data.correlationId, channel: peer.connectionId ?? null });
  if (!settled) set.answers.delete(data.correlationId);
}

/**
 * fluxsetsync: one batch of the members this node asked for. The request is answered
 * once every batch up to the one marked done has been stored, whatever order they
 * arrived in.
 * @param {object} msgObj
 * @param {object} peer
 */
function handleSync(msgObj, peer) {
  const data = msgObj.data ?? {};
  const set = sets.get(data.set);
  if (!set || data.version !== 1 || typeof data.correlationId !== 'string') return;
  const stream = set.streams.get(data.correlationId);
  if (!stream || stream.peerKey !== peer.key) return;
  const { seq, messages, done } = data;
  if (!Number.isInteger(seq) || seq < 0 || stream.received.has(seq) || !Array.isArray(messages)) return;
  if (messages.length > config.fluxapps.syncAnswerBatchSize) return;
  stream.received.add(seq);
  if (done === true) stream.last = seq;
  set.requests.note(peer.key, {
    timeoutMs: config.fluxapps.setSyncAnswerTimeoutMs,
    onTimeout: (key, id) => set.requests.settle(key, 'timeout', { id }),
  });
  stream.work = stream.work
    .then(() => take(set, messages))
    .then((stored) => { stream.stored += stored; })
    .catch((error) => log.error(`setSync - storing ${set.name} from ${peer.key}: ${error.message}`))
    .then(() => {
      if (stream.last !== null && stream.received.size === stream.last + 1) {
        set.requests.settle(peer.key, 'answered', { id: data.correlationId });
      }
    });
}

/**
 * A declared set, for its owner and tests.
 * @param {string} name
 * @returns {object|undefined}
 */
function setNamed(name) {
  return sets.get(name);
}

module.exports = {
  MERGE,
  TYPE,
  declare,
  handleChanged,
  handleIndex,
  handleIndexRequest,
  handleRequest,
  handleSync,
  mongoStore,
  offer,
  peerConnected,
  peerDisconnected,
  rootOf,
  setNamed,
};
