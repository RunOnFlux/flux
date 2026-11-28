const config = require('config');
const dbHelper = require('../dbHelper');

/**
 * What a node remembers for session grants, in its local database.
 *
 * - The replay table: each request nonce and team approval id the node has
 *   accepted. A row is written before the node acts, and the write is the check:
 *   a second write of one key is refused by its unique `_id`, so two copies of a
 *   request arriving together cannot both pass.
 * - Grant revocations: one row per Flux ID, the latest cutoff it has signed. A
 *   grant issued before it is refused.
 * - Delegation revocations: one row per revoked delegation.
 *
 * Every row expires at its own `expireAt` (a TTL index, serviceManager), set to
 * when what it guards can no longer be presented. A revocation row keeps the
 * signed line and signature it was verified from, so a peer syncing from this
 * node verifies each one itself.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function collection(name) {
  return dbHelper.databaseConnection()
    .db(config.database.local.database)
    .collection(config.database.local.collections[name]);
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
    await collection('sessionReplay').insertOne({ _id: key, expireAt: new Date(expireAt) });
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
 * @param {{key: string, nonce: string, created: number}} replayKey - created in seconds
 * @param {number} windowMs
 * @returns {Promise<boolean>} false for a nonce already accepted
 */
async function recordNonce({ key, nonce, created }, windowMs) {
  return recordOnce(`nonce ${key} ${nonce}`, created * 1000 + 2 * windowMs);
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
  const row = await collection('sessionRevocations').findOne({ _id: fluxid }, { projection: { before: 1 } });
  return row ? row.before : null;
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
    const result = await collection('sessionRevocations').updateOne(
      { _id: fluxid, before: { $lt: before } },
      { $set: { before, line, sig, expireAt: new Date(before + DAY_MS) } },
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
  return Boolean(await collection('delegationRevocations').findOne({ _id: `${owner} ${id}` }, { projection: { _id: 1 } }));
}

/**
 * Record a delegation revocation, held until the delegation would have expired.
 *
 * @param {string} owner
 * @param {string} id
 * @param {number} expires - ms
 * @param {{line: string, sig: string}} signed - the verified revocation
 * @returns {Promise<boolean>} false when already recorded
 */
async function recordDelegationRevocation(owner, id, expires, { line, sig }) {
  try {
    await collection('delegationRevocations').insertOne({
      _id: `${owner} ${id}`, line, sig, expireAt: new Date(expires),
    });
    return true;
  } catch (error) {
    if (isDuplicate(error)) return false;
    throw error;
  }
}

/**
 * Every revocation still in force, as the signed lines it was verified from.
 *
 * @param {number} now - ms
 * @returns {Promise<{grants: Array<{line: string, sig: string}>, delegations: Array<{line: string, sig: string}>}>}
 */
async function revocationsInForce(now) {
  const live = { expireAt: { $gt: new Date(now) } };
  const projection = { _id: 0, line: 1, sig: 1 };
  const [grants, delegations] = await Promise.all([
    collection('sessionRevocations').find(live, { projection }).toArray(),
    collection('delegationRevocations').find(live, { projection }).toArray(),
  ]);
  return { grants, delegations };
}

module.exports = {
  isDelegationRevoked,
  recordApproval,
  recordDelegationRevocation,
  recordGrantRevocation,
  recordNonce,
  revocationCutoff,
  revocationsInForce,
};
