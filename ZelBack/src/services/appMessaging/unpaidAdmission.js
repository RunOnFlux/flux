'use strict';

const config = require('config');
const dbHelper = require('../dbHelper');
const fluxCommunicationUtils = require('../fluxCommunicationUtils');
const networkStateService = require('../networkStateService');
const { nodeSigner } = require('../utils/nodeSigner');
const runtimeCertificate = require('../utils/runtimeCertificate');
const { clientTagFor, tagHeightIsCurrent } = require('../utils/clientTag');
const unpaidAllowances = require('../utils/unpaidAllowances');
const { globalAppsTempMessages, appsHashesCollection } = require('../utils/appConstants');
const pendingStoreChanges = require('./pendingStoreChanges');

// Whether a node takes an unpaid app message, by how many it already holds from
// the same client and from the same admitting operator.
//
// A message carries `clientTag` (utils/clientTag) from the node that admitted it,
// and that node's signature over the message travels with it as `origin`: a live
// announcement carries it as its own frame, and every reply rebuilt from storage
// sends the stored one. The signature covers the message as admittedMessage builds
// it, so any node rebuilds those bytes from the message it holds and re-checks
// them; whichever route a message takes, its tag is the one its admitting operator
// signed, and its operator is known by who signed it (operatorOf).
//
// An unpaid message without a tag is refused: every release the network allows
// tags the messages it admits.
//
// A node that is not ArcaneOS counts a message against its operator only. An
// unpaid message reaches an ArcaneOS node only from ArcaneOS nodes, so there its
// tag is the admitting node's reading of the caller; any node that signs can
// send a node that is not ArcaneOS a message under any tag, so a tag counted
// there would let it use up a client's allowance. Its own signature it cannot
// put on another operator's messages.
//
// Only unpaid messages are counted or refused. A hash with a payment on chain is
// taken whatever it carries, and is left out of every count.

const TAG_PATTERN = /^[0-9a-f]{64}$/;

// A node key in hex, compressed or not, and a signature in base64.
const ORIGIN_KEY_MAX = 130;
const ORIGIN_SIGNATURE_MAX = 100;

/**
 * An app message as the node that admits it signs it: these fields, in this
 * order, and nothing else. The admitting node builds what it broadcasts with
 * this, and every node rebuilds it to re-check that node's signature. This node
 * sets no arcaneSender; one from a node that signs it is part of the form.
 * @param {object} message
 * @returns {object}
 */
function admittedMessage({
  type, version, appSpecifications, hash, timestamp, signature, arcaneSender, clientTag, clientTagHeight, clientTagCap,
}) {
  return {
    type,
    version,
    appSpecifications,
    hash,
    timestamp,
    signature,
    // a node may send null where the message has none
    ...(typeof arcaneSender === 'boolean' && { arcaneSender }),
    clientTag,
    clientTagHeight,
    // only where a submitter range granted one
    ...(clientTagCap !== undefined && { clientTagCap }),
  };
}

/**
 * The parts of a frame that carry its signer's signature, or null when they are
 * not the shape a node sends: in version 1 the node key's public half, in
 * version 2 the node's collateral and its runtime key's certificate.
 * @param {object} frame
 * @returns {{version: 1, timestamp: number, pubKey: string, signature: string}
 *   |{version: 2, timestamp: number, from: string, cert: string, signature: string}|null}
 */
function originOf(frame) {
  const {
    version, timestamp, pubKey, from, cert, signature,
  } = frame ?? {};
  if (!Number.isFinite(timestamp)) return null;
  if (typeof signature !== 'string' || !signature || signature.length > ORIGIN_SIGNATURE_MAX) return null;
  if (version === 1) {
    if (typeof pubKey !== 'string' || !pubKey || pubKey.length > ORIGIN_KEY_MAX) return null;
    return {
      version, timestamp, pubKey, signature,
    };
  }
  if (version === 2) {
    if (!runtimeCertificate.parseCollateral(from) || !runtimeCertificate.parse(cert)) return null;
    return {
      version, timestamp, from, cert, signature,
    };
  }
  return null;
}

/**
 * The operator an admission counts against. In version 1 it is the node key, which
 * an operator's nodes share; in version 2 it is the payment address the node list
 * shows for the collateral, which an operator's nodes share.
 * @param {{version?: number, pubKey?: string, from?: string}} signer
 * @returns {Promise<string|null>} Null where the list shows no node for the collateral.
 */
async function operatorOf(signer) {
  if (signer.version !== 2) return signer.pubKey;
  const node = await networkStateService.getFluxnodeByCollateral(signer.from);
  const address = node?.payment_address;
  return typeof address === 'string' && address ? address : null;
}

/**
 * The origin and operator of a message, or why it is refused.
 * @param {object} origin
 * @returns {Promise<{refused?: string, origin?: object, originKey?: string}>}
 */
async function withOperator(origin) {
  const originKey = await operatorOf(origin);
  if (!originKey) return { refused: 'the node list shows no node for its admitting collateral' };
  return { origin, originKey };
}

/**
 * The signature of the node that admitted a tagged message, checked against the
 * message itself.
 * @param {object} message
 * @param {object} [frame] The frame the message arrived in, when it arrived alone.
 * @returns {Promise<{refused?: string, origin?: object, originKey?: string}>}
 */
async function resolveOrigin(message, frame) {
  if (message.origin === undefined) {
    if (frame?.data !== message) return { refused: 'it carries a client tag without the signature of the node that admitted it' };
    // A live frame is the admitting node's own: its signature already verified, over
    // exactly these bytes. Kept only when they are the bytes every other node will
    // rebuild from the stored message, so the stored signature checks out later.
    const origin = originOf(frame);
    if (!origin) return { refused: 'its admitting frame is malformed' };
    if (JSON.stringify(frame.data) !== JSON.stringify(admittedMessage(frame.data))) {
      return { refused: 'it is not in the form its admitting node signs' };
    }
    return withOperator(origin);
  }

  const origin = originOf(message.origin);
  if (!origin) return { refused: 'its origin is malformed' };
  const [{ result, reason }] = await fluxCommunicationUtils.verifyBroadcasts([{ ...origin, data: admittedMessage(message) }]);
  if (result === fluxCommunicationUtils.VerifyResult.UNREADABLE) {
    throw new Error(`The origin of ${message.hash} could not be verified: ${reason}`);
  }
  if (result !== fluxCommunicationUtils.VerifyResult.OK) return { refused: `its origin does not verify (${result})` };
  return withOperator(origin);
}

// The tagged messages this node has let past both allowances and not yet
// written or let go, by hash: those being admitted, and updates waiting in the
// queue for their registration. Each counts against its client and its operator
// as a stored message does, so messages admitted at the same moment are held to
// the same allowance as messages admitted one after another. An entry lives
// exactly as long as something holds it: every holder releases it once its
// message is written, refused, dropped or leaves the queue.
const inFlight = new Map();

// Every reservation and every release run one at a time, in arrival order.
// While a reservation reads the store no message leaves inFlight, so one written
// during the read is still counted, once, by its hash. A reservation holds the
// turn only for its two indexed reads.
let allowanceTurn = Promise.resolve();

/**
 * Run a task once every earlier check and release has finished.
 * @param {function(): (Promise<*>|*)} task
 * @returns {Promise<*>}
 */
function inTurn(task) {
  const run = allowanceTurn.then(task);
  allowanceTurn = run.catch(() => {});
  return run;
}

/**
 * The hashes of `hashes` the chain has paid for.
 * @param {string[]} hashes
 * @returns {Promise<Set<string>>}
 */
async function paidOf(hashes) {
  if (hashes.length === 0) return new Set();
  const paid = await dbHelper.findInDatabase(
    dbHelper.databaseConnection().db(config.database.daemon.database),
    appsHashesCollection,
    { hash: { $in: hashes } },
    { projection: { _id: 0, hash: 1 } },
  );
  return new Set(paid.map((doc) => doc.hash));
}

/**
 * The unpaid messages of each of many values of one field, in one read: stored in
 * the temporary store, or held for checking (tempMessageHold) under the admission
 * they were taken with. A message both held and stored is one hash, kept until the
 * later of its two expiries.
 * @param {'clientTag'|'originKey'} field
 * @param {string[]} values
 * @returns {Promise<Map<string, Map<string, number>>>} Each value's hashes, each
 *   with when it expires (ms since the epoch; Infinity when it carries none).
 */
async function storedUnpaidOf(field, values) {
  const appsGlobal = dbHelper.databaseConnection().db(config.database.appsglobal.database);
  const [stored, held] = await Promise.all([
    dbHelper.findInDatabase(appsGlobal, globalAppsTempMessages, { [field]: { $in: values } }, { projection: { _id: 0, hash: 1, expireAt: 1, [field]: 1 } }),
    dbHelper.findInDatabase(
      appsGlobal,
      config.database.appsglobal.collections.appsHeldMessages,
      { [`admission.${field}`]: { $in: values } },
      { projection: { _id: 0, 'message.hash': 1, expireAt: 1, [`admission.${field}`]: 1 } },
    ),
  ]);
  const byValue = new Map(values.map((value) => [value, new Map()]));
  const add = (value, hash, expireAt) => {
    const hashes = byValue.get(value);
    if (!hashes || typeof hash !== 'string') return;
    const expires = expireAt instanceof Date ? expireAt.getTime() : Infinity;
    hashes.set(hash, Math.max(hashes.get(hash) ?? -Infinity, expires));
  };
  stored.forEach((doc) => add(doc[field], doc.hash, doc.expireAt));
  held.forEach((doc) => add(doc.admission?.[field], doc.message?.hash, doc.expireAt));
  const paid = await paidOf([...new Set([...byValue.values()].flatMap((hashes) => [...hashes.keys()]))]);
  byValue.forEach((hashes) => paid.forEach((hash) => hashes.delete(hash)));
  return byValue;
}

/**
 * storedUnpaidOf for one query.
 * @param {{clientTag: string}|{originKey: string}} query
 * @returns {Promise<Map<string, number>>}
 */
async function storedUnpaid(query) {
  const [[field, value]] = Object.entries(query);
  return (await storedUnpaidOf(field, [value])).get(value);
}

/**
 * How many unpaid messages count against one sender: those stored, and those
 * in flight. A message both stored and in flight counts once.
 * @param {string[]} stored The stored unpaid hashes matching the sender.
 * @param {'clientTag'|'originKey'} field
 * @param {string} value
 * @returns {number}
 */
function pendingCount(stored, field, value) {
  let count = stored.filter((hash) => !inFlight.has(hash)).length;
  inFlight.forEach((entry) => { if (entry[field] === value) count += 1; });
  return count;
}

/**
 * The stored unpaid messages of a client and of an operator that have not expired.
 * @param {{clientTag?: string, originKey?: string}} sender
 * @param {object|null} reads storeReads, for a run of admissions.
 * @returns {Promise<{byTag: string[], byKey: string[]}>}
 */
async function storedFor({ clientTag, originKey }, reads = null) {
  const read = (query) => (reads ? reads.storedUnpaid(query) : storedUnpaid(query));
  const [tagged, keyed] = await Promise.all([
    clientTag ? read({ clientTag }) : new Map(),
    originKey ? read({ originKey }) : new Map(),
  ]);
  const now = Date.now();
  const live = (hashes) => [...hashes].filter(([, expires]) => expires > now).map(([hash]) => hash);
  return { byTag: live(tagged), byKey: live(keyed) };
}

/**
 * Reads of the store for a run of admissions, such as one sync batch: each
 * client's and each operator's stored messages are read once, and again whenever
 * pendingStoreChanges counts a change since the read. Each message admitted in
 * the run holds a place until the run's write, so it is counted from inFlight.
 * @returns {{prepare: function(string, string[]): Promise<void>,
 *   storedUnpaid: function(object): Promise<Map<string, number>>}} storedUnpaid is
 *   called in turn.
 */
function storeReads() {
  const reads = new Map();
  // The values of each field the run will ask for, read together whenever any is read.
  const prepared = new Map();
  const readPrepared = async (field) => {
    const asOf = pendingStoreChanges.count();
    (await storedUnpaidOf(field, [...prepared.get(field)])).forEach((hashes, value) => {
      reads.set(JSON.stringify({ [field]: value }), { asOf, hashes });
    });
  };
  return {
    // Reads every value of `field` the run will ask for, in one read.
    prepare(field, values) {
      return inTurn(async () => {
        if (values.length === 0) return;
        prepared.set(field, new Set(values));
        await readPrepared(field);
      });
    },
    async storedUnpaid(query) {
      const key = JSON.stringify(query);
      const kept = reads.get(key);
      if (kept && kept.asOf === pendingStoreChanges.count()) return kept.hashes;
      const [[field, value]] = Object.entries(query);
      if (prepared.get(field)?.has(value)) {
        await readPrepared(field);
        return reads.get(key).hashes;
      }
      const asOf = pendingStoreChanges.count();
      const hashes = await storedUnpaid(query);
      reads.set(key, { asOf, hashes });
      return hashes;
    },
  };
}

/**
 * Why a client or an operator may not admit another unpaid message, or null.
 * Synchronous, so that no admission can be let past between this count and the
 * reservation its caller makes on it.
 * @param {{clientTag?: string, originKey?: string, clientTagCap?: number}} sender
 *   clientTagCap is the cap a submitter range grants the client, when one does.
 * @param {{byTag: string[], byKey: string[]}} stored
 * @returns {string|null}
 */
function allowanceRefusal({ clientTag, originKey, clientTagCap: granted }, { byTag, byKey }) {
  const allowed = unpaidAllowances.allowances();
  const clientTagCap = Math.max(granted ?? 0, allowed.clientTagCap);
  const { originKeyCap } = allowed;
  if (clientTag && pendingCount(byTag, 'clientTag', clientTag) >= clientTagCap) {
    return `its client already has ${clientTagCap} unpaid app messages pending`;
  }
  if (originKey && pendingCount(byKey, 'originKey', originKey) >= originKeyCap) {
    return `its admitting operator already has ${originKeyCap} unpaid app messages pending`;
  }
  return null;
}

/**
 * Why a client or an operator may not admit another unpaid message, or null.
 * @param {{clientTag?: string, originKey?: string}} sender
 * @returns {Promise<string|null>}
 */
async function overAllowance(sender) {
  return allowanceRefusal(sender, await storedFor(sender));
}

/**
 * Hold a message's place in its client's and its operator's allowances, or
 * refuse it. A message with this hash already in flight shares that place: one
 * hash is written once.
 * @param {string} hash
 * @param {{clientTag: string, originKey: string}} sender
 * @param {object|null} reads storeReads, for a run of admissions.
 * @returns {Promise<{refused: string}|{release: function(): void}>}
 */
function reserve(hash, sender, reads) {
  return inTurn(async () => {
    const stored = await storedFor(sender, reads);
    // A hash already counted, stored, held or in flight, takes no further place.
    const counted = inFlight.has(hash) || stored.byTag.includes(hash) || stored.byKey.includes(hash);
    if (!counted) {
      const refused = allowanceRefusal(sender, stored);
      if (refused) return { refused };
    }
    return placeIn(hash, sender);
  });
}

/**
 * The in-flight place of `hash`, taken now. Called in turn.
 * @param {string} hash
 * @param {{clientTag?: string, originKey?: string, clientTagCap?: number}} sender
 * @returns {{release: function(): void, keep: function(): function(): void}}
 */
function placeIn(hash, sender) {
  let entry = inFlight.get(hash);
  if (!entry) {
    entry = { ...sender, holders: 0 };
    inFlight.set(hash, entry);
  }
  // One holder's release: gives its share back once, in turn.
  const hold = () => {
    entry.holders += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inTurn(() => {
        entry.holders -= 1;
        if (entry.holders === 0) {
          inFlight.delete(hash);
          pendingStoreChanges.changed();
        }
      });
    };
  };
  return { release: hold(), keep: hold };
}

/**
 * Who a taken message counts against: its client and its operator on an Arcane
 * node, its operator alone on a node that cannot verify a client tag.
 * @param {{clientTag?: string, originKey?: string, clientTagCap?: number}} fields
 * @returns {{clientTag?: string, originKey?: string, clientTagCap?: number}}
 */
function countedAgainst({ clientTag, originKey, clientTagCap }) {
  return process.env.FLUXOS_PATH ? { clientTag, originKey, clientTagCap } : { originKey };
}

/**
 * The place of a message admitted earlier (admitUnpaid), held again from now as
 * a reservation holds one, without asking the allowance: it was counted when it
 * was admitted.
 * @param {string} hash
 * @param {object} fields The admission's fields, as admitUnpaid gave them.
 * @returns {Promise<{release?: function(): void, keep?: function(): function(): void}>}
 */
function placeOf(hash, fields) {
  if (!fields?.originKey) return Promise.resolve({});
  return inTurn(async () => placeIn(hash, countedAgainst(fields)));
}

/**
 * Whether to take an unpaid message, and what to store with it.
 * @param {object} message The message, as it arrived.
 * @param {object} options
 * @param {object} [options.frame] The frame it arrived in, when it arrived alone.
 * @param {number} options.daemonHeight
 * @param {object} [options.reads] storeReads, when the message is one of a run.
 * @returns {Promise<{refused: string}|{fields: object, release?: function(): void,
 *   keep?: function(): function(): void}>} A tagged message that is taken holds its
 *   place in both allowances until the caller calls `release`, once the message is
 *   written, refused or let go. `keep` takes a further hold on the same place for
 *   whatever keeps the message beyond that, and returns that hold's release.
 */
async function admitUnpaid(message, { frame, daemonHeight, reads = null }) {
  const {
    clientTag, clientTagHeight, clientTagCap, arcaneSender,
  } = message;
  if (clientTag === undefined) return { refused: 'it carries no client tag' };

  if (typeof clientTag !== 'string' || !TAG_PATTERN.test(clientTag)) return { refused: 'its client tag is malformed' };
  if (!tagHeightIsCurrent(clientTagHeight, daemonHeight)) return { refused: `its client tag height ${clientTagHeight} is not current` };
  if (typeof (arcaneSender ?? false) !== 'boolean') return { refused: 'its arcaneSender is not a boolean' };
  if (clientTagCap !== undefined) {
    if (!Number.isInteger(clientTagCap) || clientTagCap <= 0) return { refused: 'its client cap is malformed' };
    const { largestClientCap } = unpaidAllowances.allowances();
    if (clientTagCap > largestClientCap) return { refused: `its client cap ${clientTagCap} is above the largest the network policy grants (${largestClientCap})` };
  }

  const resolved = await resolveOrigin(message, frame);
  if (resolved.refused) return { refused: resolved.refused };

  const place = await reserve(message.hash, countedAgainst({ clientTag, originKey: resolved.originKey, clientTagCap }), reads);
  if (place.refused) return { refused: place.refused };

  return {
    fields: {
      clientTag,
      clientTagHeight,
      // present only when its admitting node wrote one: the origin signature covers it
      ...(clientTagCap !== undefined && { clientTagCap }),
      origin: resolved.origin,
      originKey: resolved.originKey,
    },
    release: place.release,
    keep: place.keep,
  };
}

/**
 * The client tag for a message this node is about to admit, and the cap a
 * submitter range grants its caller when one does. Refuses when its client, or
 * this node's operator, has no allowance left, because every peer would refuse
 * the message.
 * @param {{remoteAddress?: string, headers?: object}} client The request's socket
 *   peer and headers.
 * @param {number} daemonHeight
 * @returns {Promise<{clientTag: string, clientTagHeight: number, clientTagCap?: number}>}
 */
async function tagSubmission(client, daemonHeight) {
  const tag = await clientTagFor(client, daemonHeight);
  const granted = unpaidAllowances.submitterCap(client);
  const signer = await nodeSigner();
  const originKey = signer ? await operatorOf(signer.sender) : null;
  if (!originKey) throw new Error('This node cannot sign an app message now');
  const over = await overAllowance({ clientTag: tag.clientTag, originKey, clientTagCap: granted ?? undefined });
  if (over) throw new Error(`The network will not take this app message: ${over}. Pending messages expire after an hour.`);
  return granted === null ? tag : { ...tag, clientTagCap: granted };
}

module.exports = {
  admitUnpaid,
  placeOf,
  storeReads,
  admittedMessage,
  overAllowance,
  tagSubmission,
};
