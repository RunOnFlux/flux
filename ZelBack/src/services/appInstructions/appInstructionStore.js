const config = require('config');
const { APP_INSTRUCTION_LINE, DELEGATION_LINE, parseLine } = require('@runonflux/flux-spec');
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
 * which everything else about it is read, and its date.
 *
 * A part also holds, under `held.<kind>`, every instruction of the kind that can still
 * be the current one: the newest the owner or the flux team gave, and each a delegate
 * gave after it. A delegate's can be cancelled later, by a revocation dated far enough
 * before it (dropDelegation); the owner's and the team's cannot, so nothing older than
 * the newest of theirs can be current again. The current one is the newest held: dated
 * later, or at the same millisecond with the greater signature. Every node holding the
 * same instructions and revocations holds the same current one, whatever order they
 * arrived in.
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

// Each app's writes, one at a time: a write reads what the record holds and decides from it.
const writing = new Map();

/**
 * Run an app's record write after the one before it.
 * @param {string} appName
 * @param {function(): Promise<*>} write
 * @returns {Promise<*>}
 */
function inTurn(appName, write) {
  const before = writing.get(appName) ?? Promise.resolve();
  const turn = before.catch(() => {}).then(write);
  writing.set(appName, turn);
  turn.finally(() => {
    if (writing.get(appName) === turn) writing.delete(appName);
  }).catch(() => {});
  return turn;
}

/**
 * Whether an instruction outranks another: dated later, or at the same millisecond
 * with the greater signature.
 * @param {{date: number, sig: string}} a
 * @param {{date: number, sig: string}} b
 * @returns {boolean}
 */
function outranks(a, b) {
  return a.date > b.date || (a.date === b.date && a.sig > b.sig);
}

/**
 * @param {object[]} entries
 * @returns {object|null} the entry that outranks the rest
 */
function newestOf(entries) {
  return entries.reduce((newest, each) => (!newest || outranks(each, newest) ? each : newest), null);
}

function isDelegated(entry) {
  return entry.delegation !== undefined;
}

/**
 * What a kind keeps of its instructions: the newest the owner or the team gave, and
 * each delegate's after it.
 * @param {object[]} entries
 * @returns {object[]}
 */
function stillCounting(entries) {
  const anchor = newestOf(entries.filter((entry) => !isDelegated(entry)));
  return entries.filter((entry) => (isDelegated(entry) ? !anchor || outranks(entry, anchor) : entry === anchor));
}

/**
 * The instructions a part holds for a kind.
 * @param {object|undefined} part
 * @param {string} kind
 * @returns {object[]}
 */
function heldOf(part, kind) {
  if (part?.held?.[kind]) return part.held[kind];
  return part?.[kind] ? [part[kind]] : [];
}

/**
 * The write that leaves a part holding `entries` for a kind, current the newest.
 * @param {string} path - the part's path in the record
 * @param {string} kind
 * @param {object[]} entries
 * @returns {{$set: object, $unset: object}}
 */
function holding(path, kind, entries) {
  if (!entries.length) return { $set: {}, $unset: { [`${path}.${kind}`]: '', [`${path}.held.${kind}`]: '' } };
  return { $set: { [`${path}.${kind}`]: newestOf(entries), [`${path}.held.${kind}`]: entries }, $unset: {} };
}

/**
 * Record a verified instruction among those its kind holds.
 *
 * A record held for another registration of the app is replaced. A record held for
 * another owner is left as it is, and the instruction is not recorded: the
 * registry's transfer settles that record first (appChanged).
 *
 * @param {object} verified - verifyAppInstruction's answer
 * @param {{line: string, sig: string, delegation?: string, 'delegation-sig'?: string}} signed
 * @param {{name: string, owner: string}} app - the app as the registry holds it, which the
 *   instruction was verified against
 * @returns {Promise<'recorded'|'held'>} `held` when this node holds it, or holds one from
 *   the owner or the team that outranks it
 */
async function recordInstruction(verified, signed, app) {
  const path = partPath(verified.component);
  const kind = kindOf(verified.change);
  const entry = {
    date: verified.date,
    line: signed.line,
    sig: signed.sig,
    ...(signed.delegation === undefined ? {} : { delegation: signed.delegation, 'delegation-sig': signed['delegation-sig'] }),
  };
  return inTurn(app.name, async () => {
    await instructions().deleteOne({ name: app.name, registration: { $ne: verified.registration } });
    const record = await instructions().findOne({ name: app.name });
    if (record && record.owner !== app.owner) return 'held';
    const part = verified.component === null ? record?.app : record?.components?.[verified.component];
    const held = heldOf(part, kind);
    if (held.some((each) => each.sig === entry.sig)) return 'held';
    const kept = stillCounting([...held, entry]);
    if (!kept.includes(entry)) return 'held';
    const write = holding(path, kind, kept);
    await instructions().updateOne(
      { name: app.name },
      {
        $set: {
          name: app.name, registration: verified.registration, owner: app.owner, receivedAt: new Date(), ...write.$set,
        },
      },
      { upsert: true },
    );
    return 'recorded';
  });
}

/**
 * Drop a revoked delegation's instructions dated from `from` on, from every record.
 * @param {string} owner - the delegation's owner
 * @param {string} id - the delegation's id
 * @param {number} from - ms
 * @returns {Promise<string[]>} the apps whose record changed
 */
async function dropDelegation(owner, id, from) {
  const cancelled = (entry) => {
    if (!isDelegated(entry) || entry.date < from) return false;
    const fields = parseLine(entry.delegation, DELEGATION_LINE)?.fields;
    return Boolean(fields) && fields.id === id && sameIdentity(fields.fluxid, owner);
  };
  const records = await instructions().find({}, { projection: { _id: 0, name: 1 } }).toArray();
  const changed = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const { name } of records) {
    // eslint-disable-next-line no-await-in-loop
    const dropped = await inTurn(name, async () => {
      const record = await instructions().findOne({ name });
      if (!record) return false;
      const $set = {};
      const $unset = {};
      partsOf(record).forEach(([path, part]) => KINDS.forEach((kind) => {
        const held = heldOf(part, kind);
        if (!held.some(cancelled)) return;
        const write = holding(path, kind, held.filter((entry) => !cancelled(entry)));
        Object.assign($set, write.$set);
        Object.assign($unset, write.$unset);
      }));
      if (!Object.keys($set).length && !Object.keys($unset).length) return false;
      await instructions().updateOne({ name }, {
        ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}),
      });
      return true;
    });
    if (dropped) changed.push(name);
  }
  return changed;
}

/**
 * A record's parts, each with its path.
 * @param {object} record
 * @returns {Array<[string, object]>}
 */
function partsOf(record) {
  return [['app', record.app], ...Object.entries(record.components ?? {}).map(([name, part]) => [`components.${name}`, part])];
}

/**
 * A part's current instruction of each kind, without what it holds besides.
 * @param {object|undefined} part
 * @returns {object}
 */
function current(part) {
  return Object.fromEntries(KINDS.filter((kind) => part?.[kind]).map((kind) => [kind, part[kind]]));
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
  return partsOf(record).flatMap(([, part]) => KINDS.flatMap((kind) => heldOf(part, kind))
    .map((entry) => Object.fromEntries(Object.entries(entry).filter(([field]) => field !== 'date'))));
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
  await inTurn(appName, async () => {
    const record = await instructions().findOne({ name: appName, owner: { $ne: owner } });
    if (!record) return;
    const team = teamFluxIds();
    const signedByTeam = (entry) => {
      const signer = parseLine(entry.line, APP_INSTRUCTION_LINE)?.fields.fluxid;
      return team.some((id) => sameIdentity(id, signer));
    };
    const $set = { owner };
    const $unset = {};
    partsOf(record).forEach(([path, part]) => KINDS.forEach((kind) => {
      const held = heldOf(part, kind);
      if (held.every(signedByTeam)) return;
      const write = holding(path, kind, held.filter(signedByTeam));
      Object.assign($set, write.$set);
      Object.assign($unset, write.$unset);
    }));
    await instructions().updateOne(
      { name: appName, owner: record.owner },
      { $set, ...(Object.keys($unset).length ? { $unset } : {}) },
    );
  });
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
  current,
  dropDelegation,
  instructionRecord,
  kindOf,
  recordInstruction,
  settleWithRegistry,
  signedInstructions,
};
