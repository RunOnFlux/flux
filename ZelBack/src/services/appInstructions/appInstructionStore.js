const config = require('config');
const dbHelper = require('../dbHelper');

/**
 * Each app's instructions: what its owner, the flux team or a delegate has set for
 * it on every node holding it (an app instruction, @runonflux/flux-spec), as this
 * node holds them.
 *
 * One record per app, in the appsglobal database where the sync streams are served
 * from, so a peer catching up verifies each instruction itself:
 *
 *   { _id: <app name, lower case>, app, registration, owner,
 *     whole: <part>, components: { <component>: <part> }, receivedAt }
 *
 * A part holds, for the whole app or one component, the newest instruction of each
 * kind: `state` (running or stopped), and the one-offs `restart`, `bounce`,
 * `redeploy` and `reinstall`. Each is `{ date, role, signer, signed }` - `signed`
 * the line, signature and any delegation it was verified from - with `value` and
 * `force` on a state and `hard` on a redeploy. An instruction replaces the one held
 * only when it is dated later, or at the same millisecond with the greater
 * signature, so every node keeps the same one whatever order they arrive in.
 *
 * A record belongs to one registration of the app and is written for the app's
 * owner at that time. It ends with the app: when the app expires, when its name is
 * registered again, and when a rebuild of the registry leaves the app out. A
 * transfer to another owner keeps only the flux team's instructions.
 */

const STATE_CHANGES = Object.freeze(['running', 'stopped']);
const KINDS = Object.freeze(['state', 'restart', 'bounce', 'redeploy', 'reinstall']);

function instructions() {
  return dbHelper.databaseConnection()
    .db(config.database.appsglobal.database)
    .collection(config.database.appsglobal.collections.appInstructions);
}

function isDuplicate(error) {
  return Boolean(error) && (error.code === 11000 || error.codeName === 'DuplicateKey');
}

const recordId = (appName) => String(appName).toLowerCase();

/**
 * The kind of instruction a change is.
 * @param {string} change - an APP_CHANGES value
 * @returns {string} one of KINDS
 */
function kindOf(change) {
  return STATE_CHANGES.includes(change) ? 'state' : change;
}

/**
 * The path of a part in a record.
 * @param {string|null} component - null for the whole app
 * @returns {string}
 */
function partPath(component) {
  return component === null ? 'whole' : `components.${component}`;
}

/**
 * Record a verified instruction, keeping the newer of it and the one held.
 *
 * A record held for another registration of the app is replaced. A record held for
 * another owner is left as it is, and the instruction is not recorded: the
 * registry's transfer settles that record first (appChanged).
 *
 * @param {object} verified - verifyAppInstruction's answer
 * @param {{line: string, sig: string, delegation?: string, 'delegation-sig'?: string}} signed
 * @param {{name: string, owner: string}} app - the app as the registry holds it, which the
 *   instruction was verified against
 * @returns {Promise<'recorded'|'held'>} `held` when this node holds it or a newer one
 */
async function recordInstruction(verified, signed, app) {
  const id = recordId(app.name);
  const at = `${partPath(verified.component)}.${kindOf(verified.change)}`;
  const entry = {
    date: verified.date,
    role: verified.role,
    signer: verified.signer,
    signed: {
      line: signed.line,
      sig: signed.sig,
      ...(signed.delegation === undefined ? {} : { delegation: signed.delegation, 'delegation-sig': signed['delegation-sig'] }),
    },
  };
  if (STATE_CHANGES.includes(verified.change)) Object.assign(entry, { value: verified.change, force: verified.force });
  if (verified.change === 'redeploy') entry.hard = verified.hard;
  await instructions().deleteOne({ _id: id, registration: { $ne: verified.registration } });
  try {
    const result = await instructions().updateOne(
      {
        _id: id,
        registration: verified.registration,
        owner: app.owner,
        $or: [
          { [`${at}.date`]: { $exists: false } },
          { [`${at}.date`]: { $lt: verified.date } },
          { [`${at}.date`]: verified.date, [`${at}.signed.sig`]: { $lt: signed.sig } },
        ],
      },
      { $set: { app: app.name, [at]: entry, receivedAt: new Date() } },
      { upsert: true },
    );
    return result.modifiedCount + result.upsertedCount > 0 ? 'recorded' : 'held';
  } catch (error) {
    // The record exists and holds this kind at a later date, or is for another owner:
    // the upsert's insert collides with it.
    if (isDuplicate(error)) return 'held';
    throw error;
  }
}

/**
 * The record of an app's instructions.
 * @param {string} appName
 * @returns {Promise<object|null>}
 */
async function instructionRecord(appName) {
  return instructions().findOne({ _id: recordId(appName) });
}

/**
 * The paths of every instruction in a record the flux team did not sign.
 * @param {object} record
 * @returns {string[]}
 */
function pathsNotSignedByTheTeam(record) {
  const parts = [['whole', record.whole], ...Object.entries(record.components ?? {}).map(([name, part]) => [`components.${name}`, part])];
  return parts.flatMap(([path, part]) => KINDS
    .filter((kind) => part?.[kind] && part[kind].role !== 'team')
    .map((kind) => `${path}.${kind}`));
}

/**
 * Settle an app's record when the registry stores its spec: a record for another
 * registration ends, and one for another owner keeps only the flux team's
 * instructions and is then the new owner's.
 * @param {string} appName
 * @param {{registration: string|null, owner: string}} app - as the registry now holds it
 * @returns {Promise<void>}
 */
async function appChanged(appName, { registration, owner }) {
  const id = recordId(appName);
  await instructions().deleteOne({ _id: id, registration: { $ne: registration } });
  const held = await instructions().findOne({ _id: id, owner: { $ne: owner } });
  if (!held) return;
  const unset = pathsNotSignedByTheTeam(held);
  await instructions().updateOne(
    { _id: id, owner: held.owner },
    { $set: { owner }, ...(unset.length ? { $unset: Object.fromEntries(unset.map((path) => [path, ''])) } : {}) },
  );
}

/**
 * End an app's record: the app has expired, or is no longer in the registry.
 * @param {string} appName
 * @returns {Promise<void>}
 */
async function appEnded(appName) {
  await instructions().deleteOne({ _id: recordId(appName) });
}

/**
 * Settle every record against the registry after a rebuild: a record whose app the
 * registry does not hold ends, and the rest are settled as appChanged settles one.
 * @param {function(string): Promise<{registration: string|null, owner: string}|null>} appOf -
 *   the app as the registry holds it, or null
 * @returns {Promise<void>}
 */
async function settleWithRegistry(appOf) {
  const held = await instructions().find({}, { projection: { _id: 1, app: 1 } }).toArray();
  // eslint-disable-next-line no-restricted-syntax
  for (const record of held) {
    // eslint-disable-next-line no-await-in-loop
    const app = await appOf(record.app);
    // eslint-disable-next-line no-await-in-loop
    if (!app) await appEnded(record.app);
    // eslint-disable-next-line no-await-in-loop
    else await appChanged(record.app, app);
  }
}

module.exports = {
  KINDS,
  appChanged,
  appEnded,
  instructionRecord,
  kindOf,
  recordInstruction,
  settleWithRegistry,
};
