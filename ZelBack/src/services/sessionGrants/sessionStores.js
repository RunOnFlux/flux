const config = require('config');
const dbHelper = require('../dbHelper');

/**
 * What a node remembers for session grants.
 *
 * - The replay table, in the local database: each request nonce and team approval
 *   id the node has accepted. A row is written before the node acts, and the write
 *   is the check: a second write of one key is refused by its unique `_id`, so two
 *   copies of a request arriving together cannot both pass.
 * - Revocations, in the appsglobal database where the app-state sync streams
 *   are served from: one row per Flux ID's latest grant cutoff (`grant <fluxid>`),
 *   a grant issued before it refused; one row per revoked delegation
 *   (`delegation <owner> <id>`), with the earliest date a revocation of it was
 *   signed (`issued`), so every node holds the same one. A row keeps the signed line and signature it was
 *   verified from, so a peer syncing from this node verifies each one itself, and
 *   `receivedAt`, the order a sync answer reads them in.
 *
 * Every row expires at its own `expireAt` (a TTL index, serviceManager), set to
 * when what it guards can no longer be presented.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function replayTable() {
  return dbHelper.databaseConnection()
    .db(config.database.local.database)
    .collection(config.database.local.collections.sessionReplay);
}

function revocations() {
  return dbHelper.databaseConnection()
    .db(config.database.appsglobal.database)
    .collection(config.database.appsglobal.collections.sessionRevocations);
}

function isDuplicate(error) {
  return Boolean(error) && (error.code === 11000 || error.codeName === 'DuplicateKey');
}

/**
 * Record a replay key, once.
 *
 * @param {string} key
 * @param {number} expireAt - when the key can no longer be presented, ms
 * @returns {Promise<boolean>} false when the key is already recorded
 */
async function recordOnce(key, expireAt) {
  try {
    await replayTable().insertOne({ _id: key, expireAt: new Date(expireAt) });
    return true;
  } catch (error) {
    if (isDuplicate(error)) return false;
    throw error;
  }
}

/**
 * The replay key of a request: its session key and nonce, held for twice the
 * freshness window after the request was signed.
 *
 * @param {{key: string, nonce: string, issued: number}} replayKey - issued in ms
 * @param {number} windowMs
 * @returns {Promise<boolean>} false for a nonce already accepted
 */
async function recordNonce({ key, nonce, issued }, windowMs) {
  return recordOnce(`nonce ${key} ${nonce}`, issued + 2 * windowMs);
}

/**
 * The replay key of a team approval, held until it expires.
 *
 * @param {{fluxid: string, id: string, expires: number}} approvalKey
 * @returns {Promise<boolean>} false for an approval already used on this node
 */
async function recordApproval({ fluxid, id, expires }) {
  return recordOnce(`approval ${fluxid} ${id}`, expires);
}

/**
 * The latest grant cutoff a Flux ID has signed.
 *
 * @param {string} fluxid
 * @returns {Promise<number|null>} ms
 */
async function revocationCutoff(fluxid) {
  const row = await revocations().findOne({ _id: `grant ${fluxid}` }, { projection: { before: 1 } });
  return row ? row.before : null;
}

/**
 * The latest grant revocation a Flux ID has signed, as it was received.
 *
 * @param {string} fluxid
 * @returns {Promise<{line: string, sig: string}|null>}
 */
async function grantRevocation(fluxid) {
  const row = await revocations().findOne({ _id: `grant ${fluxid}` }, { projection: { _id: 0, line: 1, sig: 1 } });
  return row ? { line: row.line, sig: row.sig } : null;
}

/**
 * Record a grant cutoff, keeping the later of it and any held.
 *
 * @param {string} fluxid
 * @param {number} before - ms
 * @param {{line: string, sig: string}} signed - the verified revocation
 * @returns {Promise<boolean>} true when this cutoff is now the one held
 */
async function recordGrantRevocation(fluxid, before, { line, sig }) {
  try {
    const result = await revocations().updateOne(
      { _id: `grant ${fluxid}`, before: { $lt: before } },
      {
        $set: {
          before, line, sig, receivedAt: new Date(), expireAt: new Date(before + DAY_MS),
        },
      },
      { upsert: true },
    );
    return result.modifiedCount + result.upsertedCount > 0;
  } catch (error) {
    // The row exists with a cutoff at or after this one: the upsert's insert collides.
    if (isDuplicate(error)) return false;
    throw error;
  }
}

/**
 * Whether a delegation has been revoked.
 *
 * @param {string} owner
 * @param {string} id
 * @returns {Promise<boolean>}
 */
async function isDelegationRevoked(owner, id) {
  return Boolean(await revocations().findOne({ _id: `delegation ${owner} ${id}` }, { projection: { _id: 1 } }));
}

/**
 * When a delegation was revoked: the date of the earliest revocation of it this node
 * holds, ms, or null.
 *
 * @param {string} owner
 * @param {string} id
 * @returns {Promise<number|null>}
 */
async function delegationRevokedAt(owner, id) {
  const row = await revocations().findOne({ _id: `delegation ${owner} ${id}` }, { projection: { issued: 1 } });
  return row ? row.issued : null;
}

/**
 * Record a delegation revocation, keeping the earlier of it and any held, until the
 * delegation would have expired.
 *
 * @param {string} owner
 * @param {string} id
 * @param {number} expires - ms
 * @param {number} issued - when the revocation was signed, ms
 * @param {{line: string, sig: string}} signed - the verified revocation
 * @returns {Promise<boolean>} true when this revocation is now the one held
 */
async function recordDelegationRevocation(owner, id, expires, issued, { line, sig }) {
  try {
    const result = await revocations().updateOne(
      { _id: `delegation ${owner} ${id}`, issued: { $gt: issued } },
      {
        $set: {
          line, sig, issued, receivedAt: new Date(), expireAt: new Date(expires),
        },
      },
      { upsert: true },
    );
    return result.modifiedCount + result.upsertedCount > 0;
  } catch (error) {
    // The row exists with a revocation dated at or before this one: the upsert's insert collides.
    if (isDuplicate(error)) return false;
    throw error;
  }
}

module.exports = {
  delegationRevokedAt,
  grantRevocation,
  isDelegationRevoked,
  recordApproval,
  recordDelegationRevocation,
  recordGrantRevocation,
  recordNonce,
  revocationCutoff,
};
