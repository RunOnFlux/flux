const config = require('config');
const log = require('../../lib/log');
const dbHelper = require('../dbHelper');
const dockerService = require('../dockerService');
const fluxEventBus = require('../utils/fluxEventBus');
const { AsyncGate } = require('../utils/asyncGate');

// Node-local runtime state of each app installed here, one document per app.
// Sits between the app spec (desired config, in appsInformation) and Docker
// (actual state), and survives a FluxOS restart.
//
// The app level holds what this node knows of the app as a whole: when it took
// the app (placedAt), whether it is handing the app back (leaving), and what it is
// doing to the app for its update (update). The
// component level, under components.<name>, holds the durable inputs to the
// reconciler: the operator's stop lock, the record of a restore that began
// replacing the component's data and did not finish, the crash-recovery backoff
// history and the volume record. The election/sync-derived `controllerDesired`
// is NOT here - it is in-memory, re-derived from live truth each cycle (see the
// reconcile workqueue).
//
// The document follows the app's data on this node: written when the app is
// installed, kept through spec updates and soft redeploys, and deleted when a
// removal has deleted the app's volume. A component dropped by an update loses
// its entry alone.
//
// Callers address a component by its identifier (`component_app`, or the app
// name for an app of one component) and read and write the flat field names of
// FIELD_PATHS; the paths are this module's alone.
//
// {
//   name, placedAt: Date, leaving: null | { since: Date, reason },
//   update: { switchingFrom: null | hash, doing: null | 'switching' | 'shrinking' },
//   fenced: null | { since: Date },
//   generation: null | { n, by, members: [socket address], opening? }, resetIn: null | { n, by },
//   updatedAt,
//   components: {
//     <name>: {
//       identifier,
//       operator: { stopped, force, asPrimary, startRequested, changedAt },
//       restart: { generation, requestKey, actuatedGeneration, history, burstWindow },
//       exit: { code, diedAt, stopRequestedAt },
//       container: { created, startedOnce, removedByFluxOs },
//       restore: { unfinished, unfinishedAt, scanned },
//       networkHeal: { removal, history },
//       volume: { imagePath, fsUuid, imageRemovedByFluxOs, owed, shrinkIntent, shrinkingInPlace, resizeOwed },
//       updatedAt,
//     },
//   },
// }

const appsLocalDatabase = config.database.appslocal.database;
const { appsRuntimeState } = config.database.appslocal.collections;
const { appsLocations } = config.database.appsglobal.collections;
// The collection that held placedAt before it moved onto the app's document;
// read and dropped once, by prepareCollection.
const LEGACY_PLACEMENTS = 'zelappsplacements';

const FIELD_PATHS = Object.freeze({
  operatorStopped: 'operator.stopped',
  operatorStopForce: 'operator.force',
  operatorStoppedAsPrimary: 'operator.asPrimary',
  operatorStartRequested: 'operator.startRequested',
  operatorChangedAt: 'operator.changedAt',
  restartGeneration: 'restart.generation',
  restartRequestKey: 'restart.requestKey',
  actuatedRestartGeneration: 'restart.actuatedGeneration',
  restartHistory: 'restart.history',
  autoRestartWindow: 'restart.burstWindow',
  lastExitCode: 'exit.code',
  lastDiedAt: 'exit.diedAt',
  lastStopRequestedAt: 'exit.stopRequestedAt',
  containerCreated: 'container.created',
  hasSuccessfullyStarted: 'container.startedOnce',
  removedByFluxOs: 'container.removedByFluxOs',
  restoreUnfinished: 'restore.unfinished',
  restoreUnfinishedAt: 'restore.unfinishedAt',
  restoreScanned: 'restore.scanned',
  networkHealRemoval: 'networkHeal.removal',
  networkHealHistory: 'networkHeal.history',
  volumeImagePath: 'volume.imagePath',
  volumeFsUuid: 'volume.fsUuid',
  volumeImageRemovedByFluxOs: 'volume.imageRemovedByFluxOs',
  volumeOwed: 'volume.owed',
  shrinkIntent: 'volume.shrinkIntent',
  shrinkingInPlace: 'volume.shrinkingInPlace',
  resizeOwed: 'volume.resizeOwed',
});

// Why a node is handing an app back (advancedWorkflows.GiveUpReason).
const LeavingReason = Object.freeze({
  MISPLACED: 'MISPLACED',
  OUTGROWN: 'OUTGROWN',
  UNSUITED: 'UNSUITED',
  EVACUATION: 'EVACUATION',
  SURPLUS: 'SURPLUS',
  BAD_CPU: 'BAD_CPU',
});

// crash-recovery backoff ladder: immediate, 30s, 5m, 15m, 30m cap. Tunable via
// config (harness compression); the literals are the production defaults.
const BACKOFF_DELAYS_MS = config.fluxapps.crashBackoffDelaysMs ?? [0, 30 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000];
const STABLE_RUN_MS = config.fluxapps.crashBackoffStableRunMs ?? 10 * 60 * 1000;
// only the count (capped by the ladder) and the last timestamp are ever read,
// so the persisted history never needs to grow beyond the ladder length
const MAX_HISTORY = BACKOFF_DELAYS_MS.length;
// The exit code cannot prove a fault: an image whose entrypoint is a wrapper
// script ending in `exit 0` reports a clean stop for a segfault, and no init we
// wrap around it can recover a status the image already discarded. So pacing on
// the code alone would leave such a container restarting without limit. This is
// the cause-blind backstop - this many automatic restarts ALREADY RECORDED
// inside the window is evidence of a fault whatever Docker reported, and it
// disposes into the same ladder rather than into a state a human has to clear.
//
// The count is of restarts already behind it, so at 5 the SIXTH restart is the
// one that earns a rung and the seventh is the first one held back. Six free
// restarts from a knob that reads as five is worth knowing before tuning it.
const RESTART_BURST_COUNT = config.fluxapps.restartBurstCount ?? 5;
const RESTART_BURST_WINDOW_MS = config.fluxapps.restartBurstWindowMs ?? 5 * 60 * 1000;
// What a deliberate start begins with: no rungs, and an empty burst window.
const CLEAR_LADDER = Object.freeze({ restartHistory: [], autoRestartWindow: [] });

function collection() {
  const db = dbHelper.databaseConnection();
  return db.db(appsLocalDatabase);
}

// The collection is keyed by the bare component identifier (`component_app`, or
// the app name for v1-3). Callers pass that form by convention, but convention
// across files is not an invariant: a docker-prefixed form would silently key a
// same-component twin the unique index cannot collapse (different key strings).
// Normalize at the storage boundary so the namespace is enforced in one place.
function canonical(identifier) {
  return dockerService.getBaseAppName(identifier);
}

/**
 * The app and component an identifier names. Component and app names are
 * letters and digits, so the first `_` divides them; an identifier without one
 * is an app of one component, keyed by the app's name.
 * @param {string} rawIdentifier
 * @returns {{identifier: string, app: string, component: string}}
 */
function locate(rawIdentifier) {
  const identifier = canonical(rawIdentifier);
  const cut = identifier.indexOf('_');
  return cut === -1
    ? { identifier, app: identifier, component: identifier }
    : { identifier, app: identifier.slice(cut + 1), component: identifier.slice(0, cut) };
}

function componentPath(component, field) {
  const path = FIELD_PATHS[field];
  if (!path) throw new Error(`appsRuntimeState - no field ${field}`);
  return `components.${component}.${path}`;
}

function readPath(object, path) {
  return path.split('.').reduce((value, key) => (value == null ? undefined : value[key]), object);
}

/**
 * A component's entry as the flat fields callers read.
 * @param {object} entry components.<name> of an app document
 * @returns {object}
 */
function flatten(entry) {
  const flat = { identifier: entry.identifier };
  Object.entries(FIELD_PATHS).forEach(([field, path]) => {
    const value = readPath(entry, path);
    if (value !== undefined) flat[field] = value;
  });
  if (entry.updatedAt !== undefined) flat.updatedAt = entry.updatedAt;
  return flat;
}

/**
 * The flat fields of one component, or null when the app's document holds no
 * entry for it. Rejects when the read fails.
 * @param {string} rawIdentifier
 * @returns {Promise<object|null>}
 */
async function readComponent(rawIdentifier) {
  const { app, component } = locate(rawIdentifier);
  const doc = await dbHelper.findOneInDatabase(
    collection(),
    appsRuntimeState,
    { name: app },
    { projection: { _id: 0, [`components.${component}`]: 1 } },
  );
  const entry = doc?.components?.[component];
  return entry ? flatten(entry) : null;
}

/**
 * Returns the persisted runtime-state document for a component identifier
 * (e.g. `component_app`, or the app name for v1-3 apps), or null when it has
 * none. Rejects when the read fails: an unread record is not an absent one, and
 * every lock and ladder this document holds would read as clear.
 *
 * @param {string} identifier
 * @returns {Promise<object|null>}
 */
async function getState(rawIdentifier) {
  return readComponent(rawIdentifier);
}

function isDuplicateKeyError(err) {
  return err && (err.code === 11000 || /E11000/.test(err.message || ''));
}

async function upsertApp(app, update) {
  const database = collection();
  const write = () => dbHelper.updateOneInDatabase(
    database,
    appsRuntimeState,
    { name: app },
    update,
    { upsert: true },
  );
  try {
    await write();
  } catch (err) {
    // Under the unique index, the loser of a concurrent first upsert THROWS a
    // duplicate-key error instead of converting to an update. The document
    // exists at that point, so one retry takes the update path - without it the
    // loser's write (possibly the operator stop lock, or a restart request)
    // would be silently dropped.
    if (!isDuplicateKeyError(err)) throw err;
    await write();
  }
}

async function setFields(rawIdentifier, fields) {
  const { identifier, app, component } = locate(rawIdentifier);
  const now = Date.now();
  const set = {
    name: app,
    updatedAt: now,
    [`components.${component}.identifier`]: identifier,
    [`components.${component}.updatedAt`]: now,
  };
  Object.entries(fields).forEach(([field, value]) => { set[componentPath(component, field)] = value; });
  await upsertApp(app, { $set: set });
}

/**
 * Sets the operator stop lock. This is the highest-priority desired-state
 * input — when true the reconciler must never auto-start the component. A
 * deliberate (re)start (operatorStopped=false, also install/redeploy) clears
 * the crash-recovery backoff so the component gets a fresh start.
 *
 * "Operator" here is the human working the app, not the node operator. The
 * distinction the name draws is a person deciding this component stays down
 * against the reconciler, the master/slave election or crash recovery bringing
 * it back up — so it still reads correctly now that the node operator is not
 * one of the people who can ask for it.
 *
 * The field is persisted and queried by name (`{ operatorStopped: true }`), so
 * renaming it is a migration: without one, that query stops matching on upgrade
 * and every live stop lock releases at once.
 *
 * A lock records whether this node was the component's primary when it was
 * stopped - running it, or committed to running it - and keeps that through a
 * second stop of a component already locked. Only such a lock holds the
 * component on this node; see operatorHeldIdentifiers.
 *
 * @param {string} identifier
 * @param {boolean} stopped
 * @param {object} [opts]
 * @param {boolean} [opts.force] A hard kill, not a graceful stop.
 * @param {boolean} [opts.asPrimary] This node runs the component, or is
 *   committed to running it, as it is stopped.
 * @param {number} [opts.at] When the owner's change was made, ms: an app
 *   instruction's date, or this node's clock for a command to this node. Kept
 *   as `operatorChangedAt`, which an app instruction dated earlier does not
 *   override; a write without it, which no owner made, leaves the time held.
 */
async function setOperatorStopped(identifier, stopped, opts = {}) {
  // No catch: the lock is the contract that the reconciler will not restart the
  // app. Swallowing a write failure would let the API report success while the
  // lock never persisted - the caller must surface the failure instead.
  // Either way the lock moves, a start waiting on the election is settled: a
  // stop withdraws it, and a lifted lock has nothing left to wait for.
  const fields = { operatorStopped: stopped, operatorStartRequested: false };
  if (opts.at !== undefined) fields.operatorChangedAt = opts.at;
  if (stopped) {
    // A hard kill skips the graceful shutdown window. Durable, so a crash between
    // the write and the stop cannot quietly downgrade "kill now" to a drain that
    // waits for the app to finish what it is doing.
    fields.operatorStopForce = opts.force === true;
    const held = opts.asPrimary === true ? null : await readLock(canonical(identifier));
    fields.operatorStoppedAsPrimary = opts.asPrimary === true
      || (held?.operatorStopped === true && held.operatorStoppedAsPrimary === true);
  } else {
    fields.operatorStopForce = false;
    fields.operatorStoppedAsPrimary = false;
    Object.assign(fields, CLEAR_LADDER);
  }
  await setFields(identifier, fields);
}

// The stop lock and its start request, the only fields these readers need.
// Rejects when the read fails: a lock lifted on an unread record is lifted on no
// evidence.
function readLock(identifier) {
  return readComponent(identifier);
}

/**
 * Whether the operator stop lock is on: for a caller about to commit a component
 * to running, an unread lock is not an absent one.
 *
 * @param {string} rawIdentifier
 * @returns {Promise<boolean>}
 * @throws When the lock cannot be read.
 */
async function operatorStoppedOrThrow(rawIdentifier) {
  return (await readLock(canonical(rawIdentifier)))?.operatorStopped === true;
}

/**
 * Records an operator start of a locked component whose start the primary
 * election decides, leaving the stop lock in place until the election has
 * decided it. A component with no lock has nothing to wait for and is left as
 * it is.
 *
 * The lock is what makes this node hold the component while it is stopped:
 * peers, FDM and the folder monitor all read it as this node's. Lifted at the
 * start, the component would be neither running, nor committed, nor locked until
 * the election next ran, and a standby could take it in between. Held until the
 * election decides, the hold is continuous, and survives a FluxOS restart with
 * the lock. releaseOperatorStart lifts it once the election has decided.
 *
 * Callers write through the reconciler's per-key slot, so the lock read here is
 * the lock this marks. Throws on a failed read or write, for setOperatorStopped's
 * reason: an unread lock answered as none would lift it.
 *
 * @param {string} rawIdentifier
 * @param {{at?: number}} [options] - when the owner asked, ms (setOperatorStopped's `at`)
 * @returns {Promise<boolean>} Whether a lock was found and its start recorded.
 */
async function requestOperatorStart(rawIdentifier, { at } = {}) {
  const identifier = canonical(rawIdentifier);
  const state = await readLock(identifier);
  if (state?.operatorStopped !== true) return false;
  await setFields(identifier, { operatorStartRequested: true, ...(at === undefined ? {} : { operatorChangedAt: at }) });
  return true;
}

/**
 * Lifts the stop lock of a component the operator has asked to start, once the
 * election has decided who runs it. A lock with no start request - one the
 * operator set again after asking, or never asked to lift - is left as it is.
 *
 * Callers write through the reconciler's per-key slot, which orders this read
 * against the operator's own writes, so a stop that lands after the start was
 * asked for is never lifted by the election acting on the earlier request.
 *
 * Throws on a failed read or write: an unread lock is not a lock to lift.
 *
 * @param {string} rawIdentifier
 * @returns {Promise<boolean>} Whether the lock was lifted.
 */
async function releaseOperatorStart(rawIdentifier) {
  const identifier = canonical(rawIdentifier);
  const state = await readLock(identifier);
  if (state?.operatorStopped !== true || state.operatorStartRequested !== true) return false;
  await setOperatorStopped(identifier, false);
  return true;
}

/**
 * Raises the component's restart generation, which is how an operator restart is
 * expressed as desired state rather than as a docker call from the handler.
 *
 * The reconciler bounces the container when the generation exceeds the one it
 * last actuated, so the request is level-based - replaying it changes nothing -
 * and durable, so it survives a restart of FluxOS itself.
 *
 * No catch, for setOperatorStopped's reason: a request that did not persist must
 * not be reported to the operator as one that did.
 *
 * With a `key` the request is the one restart that key asks for: a repeat of the
 * key raises nothing, decided in the same write, so a caller that cannot tell
 * whether its request landed asks again safely.
 *
 * @param {string} identifier
 * @param {object} [options]
 * @param {string} [options.key] What the restart is for.
 */
async function requestRestart(rawIdentifier, { key } = {}) {
  // Incremented by the database, never read and rewritten here. Reading first
  // asked getState for a number and got null for two different answers - "no
  // record yet" and "the read failed" - and treating the second as zero wrote a
  // generation BELOW the one already actuated, which reads as nothing pending: the
  // restart is reported and never happens. $inc has no such answer to
  // misread, and creates the field at 1 when there is no record, which is what
  // the read was for. It also counts two concurrent requests as two, where
  // read-then-write had both read the same number and one silently overwrite the
  // other.
  const { identifier, app, component } = locate(rawIdentifier);
  const generation = componentPath(component, 'restartGeneration');
  const requestKey = componentPath(component, 'restartRequestKey');
  const now = Date.now();
  const stamp = {
    name: app,
    updatedAt: now,
    [`components.${component}.identifier`]: identifier,
    [`components.${component}.updatedAt`]: now,
  };
  if (key) {
    await upsertApp(app, [{
      $set: {
        ...stamp,
        [requestKey]: key,
        [generation]: {
          $cond: [
            { $eq: [`$${requestKey}`, key] },
            `$${generation}`,
            { $add: [{ $ifNull: [`$${generation}`, 0] }, 1] },
          ],
        },
      },
    }]);
    return;
  }
  await upsertApp(app, {
    $inc: { [generation]: 1 },
    $set: stamp,
  });
}

/**
 * Marks a restart generation as actuated, so the pass that follows the bounce
 * does not bounce it again.
 *
 * Throws, unlike the recorders either side of it, because this write is not
 * history - it is the only thing that stops the next pass bouncing the container
 * again. Swallowed, a failure here read as "recorded" and the pass that followed
 * found the request still outstanding: on a node whose reads work and whose
 * writes do not, that restarted the app every POST_START_VERIFY_MS forever, on
 * the one path deliberately exempt from the backoff ladder. Losing an exit code
 * (recordExit) costs a log line; losing this one costs the app.
 *
 * @param {string} identifier
 * @param {number} generation
 * @throws when the write fails
 */
async function recordRestartGeneration(identifier, generation) {
  await setFields(identifier, { actuatedRestartGeneration: generation });
}

/**
 * Whether a restore began replacing this component's data and did not finish.
 * Rejects when the read fails: an unread mark is not a cleared one.
 * @param {string} identifier
 * @returns {Promise<boolean>}
 */
async function isRestoreUnfinished(identifier) {
  const state = await getState(identifier);
  return state?.restoreUnfinished === true;
}

/**
 * The unfinished restore's record: when it was set (the restore deleted and unpacked
 * only after it, with the folder paused), and whether a scan of the folder asked for
 * since has finished. Rejects when the read fails.
 * @param {string} identifier
 * @returns {Promise<{at: (number|null), scanned: boolean}|null>} null when no record
 *   is set; `at` is null for a record that carries no time
 */
async function unfinishedRestore(identifier) {
  const state = await getState(identifier);
  if (state?.restoreUnfinished !== true) return null;
  return {
    at: Number.isFinite(state.restoreUnfinishedAt) ? state.restoreUnfinishedAt : null,
    scanned: state.restoreScanned === true,
  };
}

/**
 * Records that syncthing finished a scan of the folder asked for while the record
 * set at `at` held it, and publishes `restore:scanned`. A record cleared or set
 * again since is left as it is, and nothing is published. Rejects when the write
 * fails.
 * @param {string} identifier
 * @param {number} at The record's time, as unfinishedRestore read it
 * @returns {Promise<void>}
 */
async function setRestoreScanned(identifier, at) {
  const { app, component } = locate(identifier);
  const result = await dbHelper.updateOneInDatabase(
    collection(),
    appsRuntimeState,
    {
      name: app,
      [componentPath(component, 'restoreUnfinished')]: true,
      [componentPath(component, 'restoreUnfinishedAt')]: at,
    },
    { $set: { [componentPath(component, 'restoreScanned')]: true, [`components.${component}.updatedAt`]: Date.now() } },
  );
  if (result?.matchedCount > 0) fluxEventBus.publish('restore:scanned', { identifier: canonical(identifier) });
}

/**
 * Records that a restore has begun replacing this component's data (true, set
 * before anything is deleted, in every sync mode) or that its data is whole
 * again or accepted as it is (false: the unpack finished, its owner started it,
 * a new volume replaced it, or it synced from a peer that holds the data). While
 * set, the reconciler keeps the component stopped and no write makes its folder
 * send. No catch: a mark that did not persist must stop the restore before it
 * deletes.
 * @param {string} identifier
 * @param {boolean} unfinished
 * @returns {Promise<void>}
 */
async function setRestoreUnfinished(identifier, unfinished) {
  await setFields(identifier, {
    restoreUnfinished: unfinished, restoreUnfinishedAt: unfinished ? Date.now() : null, restoreScanned: false,
  });
  fluxEventBus.publish('restore:record', { identifier: canonical(identifier), unfinished });
}

/**
 * The operator's stop lock and the mode they asked for, from ONE read: two
 * fields of one document, answered together so they always describe the same
 * moment. Rejects when the read fails.
 *
 * `startRequested` is a start the operator has asked for and the election has
 * not yet decided; the lock stands until it has. `asPrimary` is whether this
 * node was the component's primary when it was stopped.
 *
 * @param {string} identifier
 * @returns {Promise<{stopped: boolean, force: boolean, startRequested: boolean, asPrimary: boolean}>}
 */
async function operatorStopState(identifier) {
  const state = await getState(identifier);
  return {
    stopped: state?.operatorStopped === true,
    startRequested: state?.operatorStopped === true && state.operatorStartRequested === true,
    force: state?.operatorStopForce === true,
    asPrimary: state?.operatorStopped === true && state.operatorStoppedAsPrimary === true,
  };
}

/**
 * Every component identifier on this node that its operator stop lock holds
 * here: a lock taken while this node was the component's primary.
 *
 * A lock on any other node keeps the component down there and owns nothing.
 * When an owner stops an app on every node and starts it on every node, the
 * starts arrive one node at a time, and the node that was its primary is the
 * only one holding it whichever arrives first: it starts, and the others stand
 * aside for it. A standby's lock held as well would read to the primary as a
 * peer holding the component until that standby's own start arrived.
 *
 * A lock taken before the lock recorded this is held until its start is asked
 * for, as every lock then was.
 *
 * One query rather than a read per component. The caller is the held-components
 * answer, served on an unauthenticated route a peer reads mid-election, so a
 * findOne apiece would scale its cost with the number of components installed
 * here.
 *
 * Throws where getState swallows, and the difference is the point. getState's
 * callers ask about one component and act on this node: a read failure there
 * reads as "no lock", the reconciler leaves the container alone anyway, and the
 * next pass asks again. This answer LEAVES the node - an empty list tells a peer
 * nothing is held here, and the peer acts on that by starting a second writer on
 * the shared volume. There is no safe way to report a lock set we could not
 * read, so the caller has to fail rather than answer.
 *
 * @returns {Promise<string[]>} bare component identifiers, unprefixed
 */
async function operatorHeldIdentifiers() {
  const docs = await dbHelper.findInDatabase(
    collection(),
    appsRuntimeState,
    {},
    { projection: { _id: 0, components: 1 } },
  );
  return docs.flatMap((doc) => Object.values(doc.components || {}))
    .map(flatten)
    .filter((state) => state.operatorStopped === true
      && (state.operatorStoppedAsPrimary === true
        || (state.operatorStoppedAsPrimary === undefined && state.operatorStartRequested !== true)))
    .map((state) => state.identifier)
    .filter(Boolean);
}

/**
 * The stop lock of each component of an app on this node: whether its owner stopped
 * it, and when the lock last changed. Read by the app's name, so an app whose
 * specification is sealed answers too.
 * @param {string} appName - as the app is installed; app names are letters and digits
 * @returns {Promise<Array<{component: string, stopped: boolean, changedAt: number|null}>>}
 *   `component` is the app's name for an app of one component
 */
async function operatorLocksOf(appName) {
  const doc = await dbHelper.findOneInDatabase(
    collection(),
    appsRuntimeState,
    { name: appName },
    { projection: { _id: 0, components: 1 } },
  );
  return Object.values(doc?.components || {}).map(flatten).map((state) => ({
    component: locate(state.identifier).component,
    stopped: state.operatorStopped === true,
    changedAt: Number.isSafeInteger(state.operatorChangedAt) ? state.operatorChangedAt : null,
  }));
}

/**
 * Whether the restarts already recorded fill the burst window, read before the
 * current attempt is appended - so it answers "have there already been enough",
 * and the restart asking is the one that carries the count over.
 *
 * That restart is counted, not held: restartWaitMs runs ahead of recordRestart
 * and finds an empty ladder, so it goes back immediately and earns the first
 * rung on its way past. The one after it is the first to be made to wait.
 *
 * @param {object|null} state
 * @returns {boolean}
 */
function burstExceeded(state) {
  const recent = (state && state.autoRestartWindow) || [];
  if (recent.length < RESTART_BURST_COUNT) return false;
  return Date.now() - recent[0] <= RESTART_BURST_WINDOW_MS;
}

/**
 * Appends a restart attempt (wall-clock). Every automatic restart lands in the
 * burst window; only one with crash evidence - or one that fills the burst
 * window, which is the same conclusion reached without the exit code - also
 * walks the ladder. Both arrays are trimmed to their own bound so a
 * perpetually restarting container never grows the document unbounded.
 *
 * @param {string} identifier
 * @param {boolean} crashed - Docker reported a fault (non-zero exit or OOM kill)
 */
async function recordRestart(identifier, crashed = true) {
  try {
    const state = await getState(identifier);
    const fields = {
      autoRestartWindow: [...((state && state.autoRestartWindow) || []), Date.now()].slice(-RESTART_BURST_COUNT),
    };
    // A rung is earned by evidence of a fault - a non-zero exit, or restarts
    // arriving fast enough to be one whatever the code said - and by a component
    // that already holds rungs, which is that finding still standing.
    if (crashed || burstExceeded(state) || ((state && state.restartHistory) || []).length > 0) {
      fields.restartHistory = [...((state && state.restartHistory) || []), Date.now()].slice(-MAX_HISTORY);
    }
    await setFields(identifier, fields);
  } catch (err) {
    log.error(`appsRuntimeState - failed to record restart for ${identifier}: ${err.message}`);
  }
}

/**
 * Returns how long (ms) the reconciler must wait before the next restart is
 * allowed — 0 means restart now. Level-based: measured from the last restart
 * against the backoff ladder, so the worker re-enqueues after the remaining
 * time rather than sleeping.
 *
 * The ladder resets only when the previous run PROVABLY lasted STABLE_RUN_MS:
 * death time minus start time, where the death time is the best available
 * evidence — the recorded die event, or docker's State.FinishedAt passed in by
 * the reconciler from the inspect it already performed (docker records the
 * true death time even when the event was missed: reboot, FluxOS restart,
 * stream gap). Time since the ATTEMPT is not stability: the component sits
 * stopped in backoff between attempts, and resetting on elapsed time launders
 * a crash loop's history at any rung longer than STABLE_RUN_MS, making the
 * cap unreachable. With no death evidence at all the ladder holds — the
 * conservative direction costs at most one deeper rung, the permissive one
 * re-opens the laundering bug.
 *
 * @param {string} identifier
 * @param {number|null} lastFinishedAtMs - docker State.FinishedAt of the
 *        stopped container (ms epoch), when the caller has inspect data
 * @returns {Promise<number>}
 */
async function restartWaitMs(identifier, lastFinishedAtMs = null) {
  const state = await getState(identifier);
  // An empty ladder is a component nothing has found fault with: a clean exit is
  // the operator's own restart far more often than it is a fault, and pacing that
  // makes a deliberate restart look like an outage. recordRestart decides what
  // earns a rung; once a component holds one it is paced until it clears them,
  // whatever its exit code reads. The burst window empties while a component
  // sits out a wait, so the ladder is what has to carry the finding across one.
  const history = (state && state.restartHistory) || [];
  if (history.length === 0) return 0;

  // The ladder's last rung IS the component's last start, because a component
  // holding rungs earns one for every restart. That is what makes this a stable
  // run and not a wait it just served: if a restart could go unrecorded while
  // rungs stood, the gap measured here would be the wait itself, and any rung
  // longer than STABLE_RUN_MS would clear the ladder every time it fired.
  const lastRestart = history[history.length - 1];
  const lastDeath = Math.max(state.lastDiedAt || 0, lastFinishedAtMs || 0);
  if (lastDeath > lastRestart && lastDeath - lastRestart > STABLE_RUN_MS) {
    await setFields(identifier, { restartHistory: [] });
    return 0;
  }

  const sinceLast = Date.now() - lastRestart;
  const index = Math.min(history.length, BACKOFF_DELAYS_MS.length - 1);
  return Math.max(0, BACKOFF_DELAYS_MS[index] - sinceLast);
}

/**
 * The network-detach heal force-removes a container in order to recreate it with
 * a fresh endpoint. Between those two steps the container is legitimately absent,
 * and that fact MUST be durable: if FluxOS restarts in that window, the next
 * reconcile would otherwise see a missing container with no heal in flight, call
 * it vanished (a false tampering signal) and, on a failed recreate, uninstall the
 * whole app. This flag is the reconciler's memory of "I removed this on purpose";
 * it is set before the remove and cleared once the container is seen running AND
 * attached again (see appReconciler).
 *
 * @param {string} identifier
 * @param {boolean} removed
 */
async function setNetworkHealRemoval(identifier, removed) {
  // No catch: the flag is what keeps a failed heal from escalating to an app
  // uninstall. If it cannot be persisted, the caller must not remove the container.
  await setFields(identifier, { networkHealRemoval: removed });
}

/**
 * Whether the reconciler removed this container itself for a network heal.
 *
 * Deliberately does NOT reuse getState: getState swallows a read failure and
 * returns null, which here would read as "not a heal removal" - the DESTRUCTIVE
 * direction (the caller would treat its own removal as a vanished container,
 * record a false tampering event and, on a failed recreate, uninstall the app).
 * A read failure must be a failure, so the caller can defer instead of guess.
 *
 * @param {string} identifier
 * @returns {Promise<boolean>} - throws if the state cannot be read
 */
async function isNetworkHealRemoval(rawIdentifier) {
  const state = await readComponent(rawIdentifier);
  return state?.networkHealRemoval === true;
}

/**
 * Appends a network-heal attempt to its OWN durable ladder. Kept separate from
 * restartHistory: sharing it would cross-contaminate in both directions - a heal
 * that recreates a g: component (created, not started) would then have the very
 * container it just fixed held down by the crash ladder its own attempts grew,
 * and a crash-looping container could not be healed for up to the 30m cap.
 *
 * @param {string} identifier
 */
async function recordNetworkHealAttempt(identifier) {
  // No catch: pacing that silently fails to persist means the next pass sees an
  // empty ladder, waits 0, and hammers the destructive heal. The caller defers.
  const state = await getState(identifier);
  const history = (state && state.networkHealHistory) || [];
  history.push(Date.now());
  if (history.length > MAX_HISTORY) {
    history.splice(0, history.length - MAX_HISTORY);
  }
  await setFields(identifier, { networkHealHistory: history });
}

/**
 * How long (ms) before the next network-heal attempt is allowed - 0 means now.
 * Same ladder shape as the crash backoff (immediate, 30s, 5m, 15m, 30m cap), so
 * a container that keeps coming back detached is retried forever but at a
 * decaying rate. The ladder is reset by clearNetworkHeal once the container is
 * seen healthy, so a later, unrelated episode starts from the bottom again.
 *
 * @param {string} identifier
 * @returns {Promise<number>}
 */
async function networkHealWaitMs(identifier) {
  const state = await getState(identifier);
  const history = (state && state.networkHealHistory) || [];
  if (history.length === 0) return 0;
  const last = history[history.length - 1];
  const index = Math.min(history.length, BACKOFF_DELAYS_MS.length - 1);
  return Math.max(0, BACKOFF_DELAYS_MS[index] - (Date.now() - last));
}

/**
 * Drops all network-heal state (the removal flag and the heal ladder) once the
 * container is healthy again. Reads first so the healthy steady state - every
 * reconcile of every attached container - costs a lookup, not a write.
 *
 * @param {string} identifier
 */
async function clearNetworkHeal(identifier) {
  try {
    const state = await getState(identifier);
    if (!state) return;
    if (state.networkHealRemoval !== true && !(state.networkHealHistory || []).length) return;
    await setFields(identifier, { networkHealRemoval: false, networkHealHistory: [] });
  } catch (err) {
    // A stale flag only ever makes the reconciler MORE conservative (it keeps
    // recreating instead of escalating to an uninstall), so a failed clear is safe
    // to log and move on from - unlike a failed set, which must abort the remove.
    log.error(`appsRuntimeState - failed to clear network heal state for ${identifier}: ${err.message}`);
  }
}

/**
 * Records that FluxOS is taking this component's container down: set before the
 * removal is sent, and cleared once FluxOS creates the container again or removes
 * the app. While it is set, the container's absence is FluxOS's own, which is
 * what the reconciler asks before it calls a missing container tampering. It is
 * durable because the absence can outlast the call: a removal docker completes
 * after FluxOS stopped waiting for it, or a FluxOS restart between a removal and
 * the create that follows it.
 *
 * @param {string} identifier
 * @param {boolean} removing
 */
async function setRemovedByFluxOs(identifier, removing) {
  // No catch: a removal this record cannot cover must not be sent.
  await setFields(identifier, { removedByFluxOs: removing });
}

/**
 * Whether FluxOS took this component's container down and has not created it
 * again. Rejects when the record cannot be read: read as "no", FluxOS would call
 * its own removal tampering.
 *
 * @param {string} identifier
 * @returns {Promise<boolean>}
 */
async function isRemovedByFluxOs(rawIdentifier) {
  const state = await readComponent(rawIdentifier);
  return state?.removedByFluxOs === true;
}

/**
 * Records that the component's container exists on this node: from now on its
 * absence is one to account for, and a removal FluxOS recorded is over. Reads
 * first, so a container already recorded costs a lookup, not a write. A record
 * that fails is written by the next create, or the next pass that finds the
 * container.
 *
 * @param {string} identifier
 */
async function recordContainerCreated(identifier) {
  try {
    const state = await getState(identifier);
    if (state?.containerCreated === true && state?.removedByFluxOs !== true) return;
    await setFields(identifier, { containerCreated: true, removedByFluxOs: false });
  } catch (err) {
    log.error(`appsRuntimeState - that the container of ${identifier} exists was not recorded: ${err.message}`);
  }
}

/**
 * Clears the crash-recovery backoff: the component's next start is a deliberate
 * one and begins with no rungs and an empty burst window.
 * @param {string} identifier
 */
async function clearRestartLadder(identifier) {
  await setFields(identifier, { ...CLEAR_LADDER });
}

/**
 * Records that Docker was asked to stop the component's container, at Docker's
 * own time for the request. Only an existing record is written: a stop asked for
 * while the component is being removed does not bring its record back.
 *
 * @param {string} rawIdentifier
 * @param {number} atMs Docker's time of the stop request, ms since the epoch
 */
async function recordStopRequested(rawIdentifier, atMs) {
  const { identifier, app, component } = locate(rawIdentifier);
  try {
    await dbHelper.updateOneInDatabase(
      collection(),
      appsRuntimeState,
      { name: app, [`components.${component}`]: { $exists: true } },
      { $max: { [componentPath(component, 'lastStopRequestedAt')]: atMs } },
    );
  } catch (err) {
    log.error(`appsRuntimeState - failed to record a stop request for ${identifier}: ${err.message}`);
  }
}

/**
 * Whether Docker was asked to stop the component's container after the run that
 * started at `startedAtMs` began: that run ended because something asked it to,
 * not by dying. False when the run's start is unknown, no request is recorded, or
 * the record cannot be read - the exit is then judged as a death.
 *
 * @param {string} identifier
 * @param {number|null} startedAtMs Docker's start time of the container's last run
 * @returns {Promise<boolean>}
 */
async function stopRequestedSince(identifier, startedAtMs) {
  if (!startedAtMs) return false;
  try {
    const state = await getState(identifier);
    return (state?.lastStopRequestedAt || 0) >= startedAtMs;
  } catch (err) {
    log.error(`appsRuntimeState - cannot read the stop requests of ${identifier}: ${err.message}; its exit is judged as a death`);
    return false;
  }
}

/**
 * Records the last observed exit for diagnostics / tampering signals.
 *
 * @param {string} identifier
 * @param {number} exitCode
 */
async function recordExit(identifier, exitCode) {
  try {
    await setFields(identifier, { lastExitCode: exitCode, lastDiedAt: Date.now() });
  } catch (err) {
    log.error(`appsRuntimeState - failed to record exit for ${identifier}: ${err.message}`);
  }
}

/**
 * Marks that this component has run on this node: the reconciler saw it stay up
 * through the first-run proof window, or exit cleanly. Docker accepting a start
 * is not a run: a container that cannot work starts and dies within a second.
 * Durable, and cleared only by remove(). A component that has run here is kept,
 * down, when its container cannot be recreated; one that never has is a failed
 * install.
 *
 * @param {string} identifier
 */
async function setSuccessfullyStarted(identifier) {
  try {
    await setFields(identifier, { hasSuccessfullyStarted: true });
  } catch (err) {
    log.error(`appsRuntimeState - failed to record that ${identifier} has run: ${err.message}`);
  }
}

/**
 * Drops all runtime state for a component (on uninstall, or when an update drops
 * the component). The app's own fields stay until removeApp. Rejects when the
 * delete fails: a stop lock left behind holds a later reinstall stopped.
 *
 * @param {string} identifier
 */
async function remove(rawIdentifier) {
  const { app, component } = locate(rawIdentifier);
  await dbHelper.updateOneInDatabase(
    collection(),
    appsRuntimeState,
    { name: app },
    { $unset: { [`components.${component}`]: '' } },
  );
}

/**
 * Records where this node put a component's volume image and the filesystem
 * UUID it stamped that image with.
 *
 * The node chooses the path and the UUID, so this is the node's own account of
 * its storage: what it made, and where. It belongs beside the other facts this
 * node observed about the component rather than on the installed-apps row,
 * which is the owner's signed specification.
 *
 * @param {string} identifier Component identifier or docker app id.
 * @param {string} volumeImagePath Absolute path of the image.
 * @param {string|null} volumeFsUuid Filesystem UUID inside the image.
 */
async function setVolumeImage(identifier, volumeImagePath, volumeFsUuid) {
  await setFields(identifier, {
    volumeImagePath, volumeFsUuid: volumeFsUuid || null, volumeImageRemovedByFluxOs: false, volumeOwed: false, resizeOwed: null, shrinkIntent: null,
  });
}

/**
 * Records the filesystem UUID of the smaller image a shrink is about to rename over the
 * component's image, before the rename. Until the new image is recorded, the UUID the image
 * file carries says which of the two it is (volumeService.resolveShrinkIntent).
 *
 * Rejects when the record cannot be written: the rename must not happen without it.
 *
 * @param {string} identifier Component identifier or docker app id.
 * @param {string|null} fsUuid
 */
async function setShrinkIntent(identifier, fsUuid) {
  await setFields(identifier, { shrinkIntent: fsUuid });
}

/**
 * Records that a component's volume is being shrunk in place: set before it is unmounted, cleared
 * once its filesystem is whole at the new size. A record a FluxOS restart left behind says the
 * filesystem may be half shrunk (volumeService.ensureAppVolumeMounted checks it before mounting).
 *
 * Rejects when the record cannot be written: the volume must not be unmounted without it.
 *
 * @param {string} identifier Component identifier or docker app id.
 * @param {boolean} shrinking
 */
async function setShrinkingInPlace(identifier, shrinking) {
  await setFields(identifier, { shrinkingInPlace: shrinking });
}

/**
 * Whether a shrink in place of the component's volume was started and not finished
 * (setShrinkingInPlace). Rejects when the record cannot be read.
 *
 * @param {string} rawIdentifier Component identifier or docker app id.
 * @returns {Promise<boolean>}
 */
async function getShrinkingInPlace(rawIdentifier) {
  return (await getState(rawIdentifier))?.shrinkingInPlace === true;
}

// The key the earlier per-component layout kept an app's update record under.
const LEGACY_SWITCH_PREFIX = 'switch:';

async function setUpdateField(appName, field, value) {
  await upsertApp(appName, { $set: { name: appName, updatedAt: Date.now(), [`update.${field}`]: value } });
}

/**
 * Records the version an app announces while its update switches: set before the update's row is
 * written, cleared once its containers have started on the new version. Until then the node
 * announces the version it held before.
 *
 * Rejects when the record cannot be written: the switch must not start without it.
 *
 * @param {string} appName
 * @param {string|null} hash the version held before the switch; null once it is over
 */
async function setSwitchingFrom(appName, hash) {
  await setUpdateField(appName, 'switchingFrom', hash);
}

/**
 * Records what this node is about to do to an app for its update, which its peers are told when
 * they ask (updatePeers): 'switching' or 'shrinking' (in place), set before it asks them and
 * cleared when it backs off or its containers have started again. Rejects when the record cannot
 * be written: the node must not ask, nor go down, without it.
 * @param {string} appName
 * @param {('switching'|'shrinking'|null)} doing
 */
async function setUpdateIntent(appName, doing) {
  await setUpdateField(appName, 'doing', doing);
}

/**
 * What this node is doing to an app for its update: `doing` as setUpdateIntent recorded it, and
 * `down` while its switch is in progress (setSwitchingFrom). Rejects when the record cannot be read.
 * @param {string} appName
 * @returns {Promise<{doing: (string|null), down: boolean}>}
 */
async function updateIntent(appName) {
  const doc = await dbHelper.findOneInDatabase(collection(), appsRuntimeState, { name: appName }, { projection: { _id: 0, update: 1 } });
  return { doing: doc?.update?.doing ?? null, down: typeof doc?.update?.switchingFrom === 'string' };
}

/**
 * Clears every intent whose switch has not begun: one a process left when it stopped while asking.
 * Run once at start, before this node asks or answers.
 * @returns {Promise<void>}
 */
async function clearIntentsNotSwitching() {
  await dbHelper.updateInDatabase(
    collection(),
    appsRuntimeState,
    { 'update.doing': { $type: 'string' }, 'update.switchingFrom': { $not: { $type: 'string' } } },
    { $set: { 'update.doing': null, updatedAt: Date.now() } },
  );
}

/**
 * The apps whose update is switching, with the version each announces meanwhile. Rejects when the
 * records cannot be read.
 * @returns {Promise<Map<string, string>>} app name -> version held before the switch
 */
async function switchesInProgress() {
  const docs = await dbHelper.findInDatabase(collection(), appsRuntimeState, { 'update.switchingFrom': { $type: 'string' } }, { projection: { _id: 0, name: 1, update: 1 } });
  return new Map(docs.map((doc) => [doc.name, doc.update.switchingFrom]));
}

/**
 * The UUID a shrink was renaming over the component's image (setShrinkIntent), or null.
 * Rejects when the record cannot be read.
 *
 * @param {string} rawIdentifier Component identifier or docker app id.
 * @returns {Promise<string|null>}
 */
async function getShrinkIntent(rawIdentifier) {
  return (await getState(rawIdentifier))?.shrinkIntent ?? null;
}

/**
 * Records that FluxOS owes the component a new volume: set by an update before it
 * writes a row naming a component it installs on a new volume, by volume creation
 * before it allocates the image, and by a teardown for a new volume
 * (setVolumeImageRemovedByFluxOs); cleared when an image is recorded for the
 * component. While it is set, a volume that is missing, or an image that holds
 * no filesystem, is FluxOS's unfinished work, and the reconciler installs the
 * component on a new volume.
 *
 * Rejects when the record cannot be written: an install it cannot cover must not
 * be made.
 *
 * @param {string} identifier Component identifier or docker app id.
 */
async function setVolumeOwed(identifier) {
  await setFields(identifier, { volumeOwed: true });
}

/**
 * Whether FluxOS owes the component a new volume (setVolumeOwed). Rejects when the
 * record cannot be read: read as "no", FluxOS would call its own unfinished
 * install tampering and leave the component down.
 *
 * @param {string} rawIdentifier Component identifier or docker app id.
 * @returns {Promise<boolean>}
 */
async function isVolumeOwed(rawIdentifier) {
  const state = await readComponent(rawIdentifier);
  return state?.volumeOwed === true;
}

/**
 * Records the size an update owes the component's volume, or null once it has it: set
 * before the update's row is written, so a resize that fails or that a restart cuts short is
 * made later (volumeResizes). A new volume is owed none: recording its image clears it.
 *
 * Rejects when the record cannot be written.
 *
 * @param {string} identifier Component identifier or docker app id.
 * @param {number|null} hdd GB.
 */
async function setResizeOwed(identifier, hdd) {
  await setFields(identifier, { resizeOwed: hdd });
}

/**
 * The size owed to the component's volume (setResizeOwed), or null. Rejects when the record
 * cannot be read.
 *
 * @param {string} rawIdentifier Component identifier or docker app id.
 * @returns {Promise<number|null>}
 */
async function getResizeOwed(rawIdentifier) {
  return (await getState(rawIdentifier))?.resizeOwed ?? null;
}

/**
 * Every component whose volume is owed a size.
 *
 * @returns {Promise<Array<{identifier: string, resizeOwed: number}>>}
 */
async function resizesOwed() {
  const docs = await dbHelper.findInDatabase(collection(), appsRuntimeState, {}, { projection: { _id: 0, components: 1 } });
  return docs.flatMap((doc) => Object.values(doc.components || {}))
    .map(flatten)
    .filter((state) => state.resizeOwed > 0)
    .map(({ identifier, resizeOwed }) => ({ identifier, resizeOwed }));
}

/**
 * Records that FluxOS is deleting the component's volume image at this path: set
 * before its mount, mount directory or file is taken down, and cleared when an image is recorded for the
 * component again or its record is removed. While it is set, the image's absence
 * is FluxOS's own and the record claims no stamp for anything at the path. It is
 * durable because a FluxOS restart can fall between the delete and the write that
 * ends the component's teardown.
 *
 * A teardown that makes way for a new volume records the volume as owed
 * (setVolumeOwed) in the same write: an image a restart leaves in place is
 * recorded again at its next mount, which clears the mark. A teardown whose
 * search finds no image marks the volume owed on its own, also when a disk or
 * mount-table fault hid the image; an image that then mounts again at its
 * recorded path keeps the mark.
 *
 * Rejects when the record cannot be written: a teardown it cannot cover must not
 * be made.
 *
 * @param {string} identifier Component identifier or docker app id.
 * @param {string} volumeImagePath Absolute path of the image being deleted.
 * @param {{owed?: boolean}} [options] owed: the component is to have a new volume.
 */
async function setVolumeImageRemovedByFluxOs(identifier, volumeImagePath, { owed = false } = {}) {
  await setFields(identifier, {
    volumeImagePath, volumeFsUuid: null, volumeImageRemovedByFluxOs: true, ...(owed && { volumeOwed: true }),
  });
}

/**
 * The volume image this node recorded for a component, or null when it has
 * none - every component installed before the record existed.
 *
 * THROWS when the record cannot be read. Null is "this node recorded no
 * image", and a caller acts on that by searching the disks and trusting what
 * it finds; a database that would not answer has not established that, and
 * answering null for it hands an unverified image the standing of a recorded
 * one. This does not go through getState for that reason.
 *
 * @param {string} rawIdentifier Component identifier or docker app id.
 * @returns {Promise<{path: string, fsUuid: string|null, removedByFluxOs: boolean}|null>}
 *   removedByFluxOs: FluxOS deleted the image at the path (setVolumeImageRemovedByFluxOs)
 * @throws When the state cannot be read.
 */
async function getVolumeImage(rawIdentifier) {
  const state = await readComponent(rawIdentifier);
  if (!state || !state.volumeImagePath) return null;
  return {
    path: state.volumeImagePath,
    fsUuid: state.volumeFsUuid || null,
    removedByFluxOs: state.volumeImageRemovedByFluxOs === true,
  };
}

/**
 * Records that this node took an app now, over any time it had recorded: a hard
 * install has just created the app's volume.
 * @param {string} name App name.
 * @returns {Promise<void>}
 */
async function recordPlacement(name) {
  const placedAt = new Date();
  await upsertApp(name, { $set: { name, placedAt, updatedAt: Date.now() } });
  fluxEventBus.publish('app:placementRecorded', { name, placedAt: placedAt.toISOString(), source: 'install' });
}

/**
 * When this node took each named app, for the apps it has a time for.
 * @param {Array<string>} names App names.
 * @returns {Promise<Map<string, Date>>} placedAt by name.
 */
async function placementsOf(names) {
  const records = await dbHelper.findInDatabase(
    collection(),
    appsRuntimeState,
    { name: { $in: names }, placedAt: { $exists: true } },
    { projection: { _id: 0, name: 1, placedAt: 1 } },
  );
  return new Map(records.map(({ name, placedAt }) => [name, placedAt]));
}

/**
 * Drops the app's document: its volume is gone, and every component's entry and
 * the app's own fields with it. Rejects when the delete fails.
 * @param {string} name App name.
 * @returns {Promise<void>}
 */
async function removeApp(name) {
  const result = await dbHelper.removeDocumentsFromCollection(collection(), appsRuntimeState, { name });
  if (result?.deletedCount) fluxEventBus.publish('app:placementRemoved', { name });
}

/**
 * Drops the documents of apps not installed here.
 * @param {Array<string>} installedNames Names of the apps installed here.
 * @returns {Promise<number>} How many were removed.
 */
async function removeStrayApps(installedNames) {
  const removal = await dbHelper.removeDocumentsFromCollection(collection(), appsRuntimeState, { name: { $nin: installedNames } });
  const removed = removal?.deletedCount ?? 0;
  if (removed) log.info(`appsRuntimeState - removed ${removed} document(s) of apps not installed here`);
  fluxEventBus.publish('app:placementsTidied', { removed });
  return removed;
}

// Open once every app installed at start has a placement time.
const backfilledGate = new AsyncGate();

/**
 * Gives each installed app without a placement time one. It is dated at the
 * runningSince this node's own location row holds, so the app keeps the place
 * among its instances the network already gives it, and dated now when there is
 * no row. A time that exists is left as it is. Opens waitForBackfill.
 * @param {Array<string>} installedNames Names of the apps installed here.
 * @param {string} localSocketAddr This node's address, which its rows are filed under.
 * @returns {Promise<{created: number, fromLocationRows: number}>} What was written.
 */
async function backfillPlacements(installedNames, localSocketAddr) {
  const recorded = await placementsOf(installedNames);
  const missing = installedNames.filter((name) => !recorded.has(name));

  const ownRows = missing.length
    ? await dbHelper.findInDatabase(
      dbHelper.databaseConnection().db(config.database.appsglobal.database),
      appsLocations,
      { ip: localSocketAddr, name: { $in: missing } },
      { projection: { _id: 0, name: 1, runningSince: 1 } },
    )
    : [];
  const rowSince = new Map(ownRows.filter((row) => row.runningSince).map((row) => [row.name, new Date(row.runningSince)]));
  const now = new Date();
  let created = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const name of missing) {
    const placedAt = rowSince.get(name) ?? now;
    try {
      // eslint-disable-next-line no-await-in-loop
      await dbHelper.updateOneInDatabase(
        collection(),
        appsRuntimeState,
        { name, placedAt: { $exists: false } },
        { $set: { name, placedAt } },
        { upsert: true },
      );
      created += 1;
      fluxEventBus.publish('app:placementRecorded', { name, placedAt: placedAt.toISOString(), source: rowSince.has(name) ? 'locationRow' : 'now' });
    } catch (err) {
      // A time recorded since the read above: the unique name refuses the insert,
      // and the time that is there stands.
      if (!isDuplicateKeyError(err)) throw err;
    }
  }

  if (missing.length) {
    log.info(`appsRuntimeState - recorded ${created} placement time(s), ${rowSince.size} from this node's location rows`);
  }
  fluxEventBus.publish('app:placementsBackfilled', { created, fromLocationRows: rowSince.size });
  backfilledGate.open();
  return { created, fromLocationRows: rowSince.size };
}

/**
 * Resolves once every app installed at start has a placement time.
 * @returns {Promise<void>}
 */
function waitForBackfill() {
  return backfilledGate.wait();
}

/**
 * Marks that this node is handing the app back. Set before the node counts the
 * copies that stay, so a copy counting at the same time does not count this one:
 * of two copies that both mark and then count, the second to count sees the
 * first's mark. A copy that is marked answers "leaving" to anyone who asks.
 * An app already marked keeps its time. Rejects when the write fails: a removal
 * this mark does not cover must not be made.
 * @param {string} name App name.
 * @param {string} reason A LeavingReason.
 * @returns {Promise<void>}
 */
async function setLeaving(name, reason) {
  if (!Object.values(LeavingReason).includes(reason)) throw new Error(`appsRuntimeState - no leaving reason ${reason}`);
  await upsertApp(name, [{
    $set: {
      name,
      updatedAt: Date.now(),
      leaving: { $ifNull: ['$leaving', { since: '$$NOW', reason }] },
    },
  }]);
}

/**
 * Ends the app's leaving mark: the node holds the app again.
 * @param {string} name App name.
 * @returns {Promise<void>}
 */
async function clearLeaving(name) {
  await dbHelper.updateOneInDatabase(
    collection(),
    appsRuntimeState,
    { name },
    { $set: { leaving: null, updatedAt: Date.now() } },
  );
}

/**
 * The app's leaving mark, or null when this node holds the app. Rejects when the
 * read fails: an unread mark is not an absent one, and a copy that cannot read
 * its own mark must not answer that it is staying.
 * @param {string} name App name.
 * @returns {Promise<{since: Date, reason: string}|null>}
 */
async function leavingOf(name) {
  const doc = await dbHelper.findOneInDatabase(collection(), appsRuntimeState, { name }, { projection: { _id: 0, leaving: 1 } });
  return doc?.leaving || null;
}

/**
 * The names of the apps this node is handing back. Rejects when the read fails:
 * a copy that cannot read its marks must not answer that it is staying.
 * @returns {Promise<string[]>}
 */
async function leavingApps() {
  const docs = await dbHelper.findInDatabase(
    collection(),
    appsRuntimeState,
    { leaving: { $type: 'object' } },
    { projection: { _id: 0, name: 1 } },
  );
  return docs.map((doc) => doc.name);
}

/**
 * Marks that this node fenced the app's g: components: it lost its peer set while
 * running them, and holds them stopped with their folders paused until it can
 * tell whether another holder took them over. Outlives a FluxOS restart, so a
 * node still cut off does not start them again. A marked app keeps its time.
 * Rejects when the write fails.
 * @param {string} name App name.
 * @returns {Promise<void>}
 */
async function setFenced(name) {
  await upsertApp(name, [{
    $set: {
      name,
      updatedAt: Date.now(),
      fenced: { $ifNull: ['$fenced', { since: '$$NOW' }] },
    },
  }]);
}

/**
 * Ends the app's fence: its folders no longer hold anything another holder could
 * be given in place of its own.
 * @param {string} name App name.
 * @returns {Promise<void>}
 */
async function clearFenced(name) {
  await dbHelper.updateOneInDatabase(
    collection(),
    appsRuntimeState,
    { name },
    { $set: { fenced: null, updatedAt: Date.now() } },
  );
}

/**
 * The app's fence, or null. Rejects when the read fails: an unread fence is not
 * an absent one.
 * @param {string} name App name.
 * @returns {Promise<{since: Date}|null>}
 */
async function fencedOf(name) {
  const doc = await dbHelper.findOneInDatabase(collection(), appsRuntimeState, { name }, { projection: { _id: 0, fenced: 1 } });
  return doc?.fenced || null;
}

/**
 * Whether the app a component belongs to is fenced. Rejects when the read fails.
 * @param {string} identifier
 * @returns {Promise<boolean>}
 */
async function isFenced(identifier) {
  return (await fencedOf(locate(identifier).app)) !== null;
}

/**
 * The generation of the app's g: folders this node holds, or null: the holders it
 * shares the folders with (folderGeneration). Rejects when the read fails: an
 * unread generation is not an absent one.
 * @param {string} name App name.
 * @returns {Promise<{n: number, by: string, members: string[]}|null>}
 */
async function generationOf(name) {
  const doc = await dbHelper.findOneInDatabase(collection(), appsRuntimeState, { name }, { projection: { _id: 0, generation: 1 } });
  return doc?.generation ?? null;
}

/**
 * Records the generation of the app's g: folders this node holds, or none.
 * `opening` is kept while this node, having opened it, has not started on it.
 * Rejects when the write fails.
 * @param {string} name App name.
 * @param {{n: number, by: string, members: string[], opening?: object}|null} generation
 * @returns {Promise<void>}
 */
async function setGeneration(name, generation) {
  const stored = generation ? {
    n: generation.n, by: generation.by, members: [...generation.members], ...(generation.opening ? { opening: generation.opening } : {}),
  } : null;
  await upsertApp(name, { $set: { name, updatedAt: Date.now(), generation: stored } });
}

/**
 * Records that this node, outside the given generation of the app's g: folders and
 * running none of its g: components, is ready to be admitted to it: its copy is
 * kept until it enters, and emptied then (folderGeneration).
 * @param {string} name App name.
 * @param {{n: number, by: string}|null} generation
 * @returns {Promise<void>}
 */
async function recordReady(name, generation) {
  await upsertApp(name, { $set: { name, updatedAt: Date.now(), readyIn: generation ? { n: generation.n, by: generation.by } : null } });
}

/**
 * The generation this node is ready to be admitted to, or null. Rejects when the
 * read fails.
 * @param {string} name App name.
 * @returns {Promise<{n: number, by: string}|null>}
 */
async function readyGenerationOf(name) {
  const doc = await dbHelper.findOneInDatabase(collection(), appsRuntimeState, { name }, { projection: { _id: 0, readyIn: 1 } });
  return doc?.readyIn ?? null;
}

/**
 * Per app, the generation of its g: folders this node holds - its number, its
 * opener, its members, and the generation it was opened from while its opener has
 * not started on it - and the one this node is ready to be admitted to:
 * { generation: { name: {n, by, members, opening?: {previous}} }, ready: { name: {n, by} } }.
 * @returns {Promise<{generation: object, ready: object}>}
 */
async function generationAnswers() {
  const docs = await dbHelper.findInDatabase(
    collection(),
    appsRuntimeState,
    { $or: [{ generation: { $type: 'object' } }, { readyIn: { $type: 'object' } }] },
    { projection: { _id: 0, name: 1, generation: 1, readyIn: 1 } },
  );
  const generation = {};
  const ready = {};
  docs.forEach((doc) => {
    if (doc.generation) generation[doc.name] = answeredGeneration(doc.generation);
    if (doc.readyIn) ready[doc.name] = { n: doc.readyIn.n, by: doc.readyIn.by };
  });
  return { generation, ready };
}

/**
 * A stored generation as another holder is told it.
 * @param {{n: number, by: string, members: string[], opening?: {previous: object|null}}} generation
 * @returns {{n: number, by: string, members: string[], opening?: {previous: object|null}}}
 */
function answeredGeneration(generation) {
  return {
    n: generation.n,
    by: generation.by,
    members: [...(generation.members ?? [])],
    ...(generation.opening ? { opening: { previous: generation.opening.previous ?? null } } : {}),
  };
}

/**
 * Moves each per-component document of the earlier layout onto its app's
 * document, and the earlier placement records with them.
 *
 * Idempotent: a per-component document is deleted only once its fields are on
 * the app's document, and a placement time is written only where the app has
 * none, so a start interrupted part way finishes the move on the next.
 * @param {object} database
 * @returns {Promise<{components: number, placements: number}>}
 */
async function migrateLegacyLayout(database) {
  const legacy = await dbHelper.findInDatabase(
    database,
    appsRuntimeState,
    { identifier: { $exists: true }, components: { $exists: false } },
    {},
  );
  // eslint-disable-next-line no-restricted-syntax
  for (const doc of legacy) {
    if (String(doc.identifier).startsWith(LEGACY_SWITCH_PREFIX)) {
      const appName = doc.identifier.slice(LEGACY_SWITCH_PREFIX.length);
      // eslint-disable-next-line no-await-in-loop
      await upsertApp(appName, { $set: { name: appName, 'update.switchingFrom': doc.switchingFrom ?? null, 'update.doing': doc.doing ?? null } });
    } else {
      const flat = Object.fromEntries(Object.entries(doc).filter(([field]) => FIELD_PATHS[field]));
      // eslint-disable-next-line no-await-in-loop
      await setFields(doc.identifier, flat);
    }
    // eslint-disable-next-line no-await-in-loop
    await dbHelper.removeDocumentsFromCollection(database, appsRuntimeState, { _id: doc._id });
  }
  const collections = await database.listCollections({ name: LEGACY_PLACEMENTS }).toArray();
  let placements = 0;
  if (collections.length) {
    const records = await dbHelper.findInDatabase(database, LEGACY_PLACEMENTS, {}, { projection: { _id: 0, name: 1, placedAt: 1 } });
    // eslint-disable-next-line no-restricted-syntax
    for (const { name, placedAt } of records) {
      if (name && placedAt) {
        // eslint-disable-next-line no-await-in-loop
        await upsertApp(name, [{ $set: { name, placedAt: { $ifNull: ['$placedAt', placedAt] } } }]);
        placements += 1;
      }
    }
    await database.collection(LEGACY_PLACEMENTS).drop();
  }
  if (legacy.length || placements) {
    log.info(`appsRuntimeState - moved ${legacy.length} component document(s) and ${placements} placement record(s) onto their apps' documents`);
  }
  return { components: legacy.length, placements };
}

/**
 * Prepares the collection for use: merges any same-identifier twins of the
 * earlier per-component layout, moves that layout onto one document per app, and
 * creates the unique index that keeps one document per app.
 *
 * Twins exist on nodes that wrote before the earlier unique index did
 * (concurrent first upserts both insert without one). Because every later update
 * matched an ARBITRARY twin, fields scatter across them - the operator lock on
 * one, the backoff history on the other - so the merge is field-wise rather than
 * keeping one doc whole: dropping a doc could drop a real operator lock, whose
 * loss would auto-start a deliberately stopped app.
 *
 * Rejects when any step fails, so boot's schema preparation runs it again.
 */
async function prepareCollection() {
  const database = collection();
  const all = await dbHelper.findInDatabase(database, appsRuntimeState, { identifier: { $exists: true }, components: { $exists: false } }, {});
  const byIdentifier = new Map();
  // eslint-disable-next-line no-restricted-syntax
  for (const doc of all) {
    const list = byIdentifier.get(doc.identifier) || [];
    list.push(doc);
    byIdentifier.set(doc.identifier, list);
  }
  // eslint-disable-next-line no-restricted-syntax
  for (const [identifier, twins] of byIdentifier) {
    if (twins.length > 1) {
      // Oldest first, so every field any twin carries survives and the newest
      // value of each wins. Fields scatter across twins - that is the whole
      // reason this merge exists - so taking them from one document would
      // drop exactly what the scatter put on the other, and a field added to
      // this document later would be lost without ever being named here.
      // What follows overrides the ones whose correct value is not simply
      // "whichever was written last".
      const oldestFirst = [...twins].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
      // The image record is one claim - that the file at this path carries
      // this UUID, or that FluxOS deleted it - so it moves whole. Merged field-wise it could take
      // the path from one twin and the stamp from another, and a record
      // saying an image carries a UUID it never carried refuses that volume
      // for good: the refusal returns before the line that would replace it.
      const withImage = oldestFirst.filter((t) => t.volumeImagePath);
      const image = withImage.length ? withImage[withImage.length - 1] : null;
      // The record of an unfinished restore is one claim too: held, since when,
      // and whether a scan has run since. Its time and scan state come from the
      // twin that holds it, or a held record could lose the time a heal needs.
      const withRestore = oldestFirst.filter((t) => t.restoreUnfinished === true);
      const restore = withRestore.length ? withRestore[withRestore.length - 1] : null;
      const merged = {
        ...Object.assign({}, ...oldestFirst),
        ...(image ? {
          volumeImagePath: image.volumeImagePath,
          volumeFsUuid: image.volumeFsUuid || null,
          volumeImageRemovedByFluxOs: image.volumeImageRemovedByFluxOs === true,
          shrinkIntent: image.shrinkIntent || null,
        } : {}),
        identifier,
        // a lock anywhere is a lock: never auto-start a deliberately stopped app
        operatorStopped: twins.some((t) => t.operatorStopped === true),
        // a force anywhere is a force: a kill must never be merged down into a
        // graceful stop the operator did not ask for
        operatorStopForce: twins.some((t) => t.operatorStopForce === true),
        // a removal anywhere is FluxOS's: the absence it explains is not tampering
        removedByFluxOs: twins.some((t) => t.removedByFluxOs === true),
        // an unfinished shrink anywhere leaves the filesystem to be checked before it is mounted
        shrinkingInPlace: twins.some((t) => t.shrinkingInPlace === true),
        // an unfinished restore anywhere holds the component: starting it on a
        // half-replaced folder is the harm, and the owner can start it
        ...(restore ? {
          restoreUnfinished: true,
          restoreUnfinishedAt: restore.restoreUnfinishedAt ?? null,
          restoreScanned: restore.restoreScanned === true,
        } : { restoreUnfinished: false }),
        // a start waits on the election only if no locked twin withholds it: a
        // stop without one is the operator's later word
        operatorStartRequested: twins.some((t) => t.operatorStopped === true)
          && twins.every((t) => t.operatorStopped !== true || t.operatorStartRequested === true),
        // the highest request wins and the lowest actuation does, so a restart
        // asked for on either doc still bounces the container once
        restartGeneration: Math.max(0, ...twins.map((t) => t.restartGeneration || 0)),
        actuatedRestartGeneration: Math.min(...twins.map((t) => t.actuatedRestartGeneration || 0)),
        // likewise, a heal-removal anywhere means a heal may be mid-flight: keep
        // the reconciler on the recreate path rather than the uninstall path
        networkHealRemoval: twins.some((t) => t.networkHealRemoval === true),
        networkHealHistory: [...new Set(twins.flatMap((t) => t.networkHealHistory || []))].sort((a, b) => a - b).slice(-MAX_HISTORY),
        restartHistory: [...new Set(twins.flatMap((t) => t.restartHistory || []))].sort((a, b) => a - b).slice(-MAX_HISTORY),
        autoRestartWindow: [...new Set(twins.flatMap((t) => t.autoRestartWindow || []))].sort((a, b) => a - b).slice(-RESTART_BURST_COUNT),
        updatedAt: Math.max(...twins.map((t) => t.updatedAt || 0)),
      };
      // the read projects _id away, but a spread of whatever the documents
      // carry must not be the thing that reintroduces it into a $set
      delete merged._id;
      const stopRequestedAt = Math.max(0, ...twins.map((t) => t.lastStopRequestedAt || 0));
      if (stopRequestedAt > 0) merged.lastStopRequestedAt = stopRequestedAt;
      const newestExit = twins.filter((t) => t.lastDiedAt !== undefined).sort((a, b) => b.lastDiedAt - a.lastDiedAt)[0];
      if (newestExit) {
        merged.lastExitCode = newestExit.lastExitCode;
        merged.lastDiedAt = newestExit.lastDiedAt;
      }
      log.warn(`appsRuntimeState - merged ${twins.length} duplicate docs for ${identifier} (operatorStopped=${merged.operatorStopped}, ${merged.restartHistory.length} restart entries)`);
      // The merge lands on one twin before the others go, so a failure part way
      // leaves duplicates for the next start to merge, never no record at all.
      const kept = oldestFirst[oldestFirst.length - 1]._id;
      // eslint-disable-next-line no-await-in-loop
      await dbHelper.updateOneInDatabase(database, appsRuntimeState, { _id: kept }, { $set: merged });
      // eslint-disable-next-line no-await-in-loop
      await dbHelper.removeDocumentsFromCollection(database, appsRuntimeState, { identifier, _id: { $ne: kept } });
    }
  }
  const exists = (await database.listCollections({ name: appsRuntimeState }).toArray()).length > 0;
  const indexes = exists ? await database.collection(appsRuntimeState).indexes() : [];
  if (indexes.some((index) => index.name === 'identifier_unique')) {
    await database.collection(appsRuntimeState).dropIndex('identifier_unique');
  }
  await migrateLegacyLayout(database);
  await database.collection(appsRuntimeState).createIndex({ name: 1 }, { unique: true, name: 'name_unique' });
}

module.exports = {
  prepareCollection,
  getState,
  setOperatorStopped,
  requestOperatorStart,
  releaseOperatorStart,
  operatorStoppedOrThrow,
  operatorStopState,
  isRestoreUnfinished,
  unfinishedRestore,
  setRestoreScanned,
  setRestoreUnfinished,
  operatorHeldIdentifiers,
  operatorLocksOf,
  recordRestart,
  requestRestart,
  recordRestartGeneration,
  restartWaitMs,
  setNetworkHealRemoval,
  isNetworkHealRemoval,
  recordNetworkHealAttempt,
  networkHealWaitMs,
  clearNetworkHeal,
  setRemovedByFluxOs,
  isRemovedByFluxOs,
  recordContainerCreated,
  recordExit,
  setSuccessfullyStarted,
  clearRestartLadder,
  recordStopRequested,
  stopRequestedSince,
  setVolumeImage,
  setShrinkIntent,
  getShrinkIntent,
  setShrinkingInPlace,
  getShrinkingInPlace,
  setSwitchingFrom,
  switchesInProgress,
  setUpdateIntent,
  updateIntent,
  clearIntentsNotSwitching,
  setVolumeImageRemovedByFluxOs,
  setVolumeOwed,
  setResizeOwed,
  getResizeOwed,
  resizesOwed,
  isVolumeOwed,
  getVolumeImage,
  remove,
  recordPlacement,
  placementsOf,
  removeApp,
  removeStrayApps,
  backfillPlacements,
  waitForBackfill,
  setLeaving,
  clearLeaving,
  leavingOf,
  leavingApps,
  LeavingReason,
  setFenced,
  clearFenced,
  fencedOf,
  isFenced,
  generationOf,
  setGeneration,
  recordReady,
  readyGenerationOf,
  generationAnswers,
  FIELD_PATHS,
  BACKOFF_DELAYS_MS,
  STABLE_RUN_MS,
  MAX_HISTORY,
  RESTART_BURST_COUNT,
  RESTART_BURST_WINDOW_MS,
};
