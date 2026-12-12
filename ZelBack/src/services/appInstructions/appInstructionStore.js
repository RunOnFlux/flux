const config = require('config');
const { APP_INSTRUCTION_LINE, parseLine } = require('@runonflux/flux-spec');
const dbHelper = require('../dbHelper');
const { teamFluxIds } = require('../sessionGrants/sessionAuth');
const { sameIdentity } = require('../sessionGrants/sessionCaller');

/**
 * Each app's instructions: what its owner, the flux team or a delegate has set for
 * it on every node holding it (an app instruction, @runonflux/flux-spec), as this
 * node holds them.
 *
 * One record per app, in the appsglobal database where the sync streams are served
 * from, so a peer catching up verifies each instruction itself:
 *
 *   { name, registration, owner, app: <part>, components: { <component>: <part> }, receivedAt }
 *
 * `name` is the app's name as the registry spells it; every caller passes that
 * spelling. `app` holds the instructions for the whole app, `components.<name>`
 * those for one component. A part holds the newest instruction of each kind:
 * `runState` (running or stopped), and the one-offs `restart`, `bounce`,
 * `redeploy`, `reinstall` and `remove`. Each is `{ date, line, sig }`, with
 * `delegation` and `delegation-sig` for a delegate's: the signed instruction, from
 * which everything else about it is read, and its date. An instruction replaces the
 * one held only when it is dated later, or at the same millisecond with the greater
 * signature, so every node keeps the same one whatever order they arrive in.
 *
 * A record belongs to one registration of the app and is written for the app's
 * owner at that time. It ends with the app: when the app expires, when its name is
 * registered again, and when a rebuild of the registry leaves the app out. A
 * transfer to another owner keeps only the flux team's instructions.
 */

const RUN_STATES = Object.freeze(['running', 'stopped']);
const KINDS = Object.freeze(['runState', 'restart', 'bounce', 'redeploy', 'reinstall', 'remove']);

function instructions() {
  return dbHelper.databaseConnection()
    .db(config.database.appsglobal.database)
    .collection(config.database.appsglobal.collections.appInstructions);
}

function isDuplicate(error) {
  return Boolean(error) && (error.code === 11000 || error.codeName === 'DuplicateKey');
}

/**
 * The kind of instruction a change is.
 * @param {string} change - an APP_CHANGES value
 * @returns {string} one of KINDS
 */
function kindOf(change) {
  return RUN_STATES.includes(change) ? 'runState' : change;
}

/**
 * The path of a part in a record.
 * @param {string|null} component - null for the whole app
 * @returns {string}
 */
function partPath(component) {
  return component === null ? 'app' : `components.${component}`;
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
  const at = `${partPath(verified.component)}.${kindOf(verified.change)}`;
  const entry = {
    date: verified.date,
    line: signed.line,
    sig: signed.sig,
    ...(signed.delegation === undefined ? {} : { delegation: signed.delegation, 'delegation-sig': signed['delegation-sig'] }),
  };
  await instructions().deleteOne({ name: app.name, registration: { $ne: verified.registration } });
  try {
    const result = await instructions().updateOne(
      {
        name: app.name,
        registration: verified.registration,
        owner: app.owner,
        $or: [
          { [`${at}.date`]: { $exists: false } },
          { [`${at}.date`]: { $lt: verified.date } },
          { [`${at}.date`]: verified.date, [`${at}.sig`]: { $lt: signed.sig } },
        ],
      },
      { $set: { [at]: entry, receivedAt: new Date() } },
      { upsert: true },
    );
    return result.modifiedCount + result.upsertedCount > 0 ? 'recorded' : 'held';
  } catch (error) {
    // The record exists and holds this kind at a later date, or is for another owner:
    // the upsert's insert collides with it on the unique name.
    if (isDuplicate(error)) return 'held';
    throw error;
  }
}

/**
 * The record of an app's instructions.
 * @param {string} appName - as the registry spells it
 * @returns {Promise<object|null>}
 */
async function instructionRecord(appName) {
  return instructions().findOne({ name: appName });
}

/**
 * Every instruction a record holds, as signed: what a peer catching up verifies.
 * @param {object} record
 * @returns {Array<{line: string, sig: string, delegation?: string, 'delegation-sig'?: string}>}
 */
function signedInstructions(record) {
  const parts = [record.app, ...Object.values(record.components ?? {})];
  return parts.flatMap((part) => KINDS.filter((kind) => part?.[kind])
    .map((kind) => Object.fromEntries(Object.entries(part[kind]).filter(([field]) => field !== 'date'))));
}

/**
 * The paths of every instruction in a record the flux team did not sign, by the
 * team list this node holds now.
 * @param {object} record
 * @returns {string[]}
 */
function pathsNotSignedByTheTeam(record) {
  const team = teamFluxIds();
  const signedByTeam = (entry) => {
    const signer = parseLine(entry.line, APP_INSTRUCTION_LINE)?.fields.fluxid;
    return team.some((id) => sameIdentity(id, signer));
  };
  const parts = [['app', record.app], ...Object.entries(record.components ?? {}).map(([name, part]) => [`components.${name}`, part])];
  return parts.flatMap(([path, part]) => KINDS
    .filter((kind) => part?.[kind] && !signedByTeam(part[kind]))
    .map((kind) => `${path}.${kind}`));
}

/**
 * Settle an app's record when the registry stores its spec: a record for another
 * registration ends, and one for another owner keeps only the flux team's
 * instructions and is then the new owner's.
 * @param {string} appName - as the registry spells it
 * @param {{registration: string|null, owner: string}} app - as the registry now holds it
 * @returns {Promise<void>}
 */
async function appChanged(appName, { registration, owner }) {
  await instructions().deleteOne({ name: appName, registration: { $ne: registration } });
  const held = await instructions().findOne({ name: appName, owner: { $ne: owner } });
  if (!held) return;
  const unset = pathsNotSignedByTheTeam(held);
  await instructions().updateOne(
    { name: appName, owner: held.owner },
    { $set: { owner }, ...(unset.length ? { $unset: Object.fromEntries(unset.map((path) => [path, ''])) } : {}) },
  );
}

/**
 * End an app's record: the app has expired, or is no longer in the registry.
 * @param {string} appName - as the registry spells it
 * @returns {Promise<void>}
 */
async function appEnded(appName) {
  await instructions().deleteOne({ name: appName });
}

/**
 * Settle every record against the registry after a rebuild: a record whose app the
 * registry does not hold ends, and the rest are settled as appChanged settles one.
 * @param {function(string): Promise<{registration: string|null, owner: string}|null>} appOf -
 *   the app as the registry holds it, or null
 * @returns {Promise<void>}
 */
async function settleWithRegistry(appOf) {
  const held = await instructions().find({}, { projection: { _id: 0, name: 1 } }).toArray();
  // eslint-disable-next-line no-restricted-syntax
  for (const { name } of held) {
    // eslint-disable-next-line no-await-in-loop
    const app = await appOf(name);
    // eslint-disable-next-line no-await-in-loop
    if (!app) await appEnded(name);
    // eslint-disable-next-line no-await-in-loop
    else await appChanged(name, app);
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
  signedInstructions,
};
