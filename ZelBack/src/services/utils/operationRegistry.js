// A manager per app: every operation on an app - an install, a removal, a
// redeploy, a backup, a restore, an owner's start, stop or restart, the heal
// of a folder an unfinished restore left, the hand-back of a copy the node
// gives up, and the reconciler's rebuild of a container - is sent to
// the app's manager with submit(), which runs them one at a time and releases the
// app when each ends, on every exit. Nothing is released on a timer. When the app
// is busy, the arriving operation's rule decides:
//   - a removal stops the running operation at its next step (preempt), refuses
//     what is pending, and runs next; a removal of the same target (the app, or
//     one component) arriving while one is pending or running gets that removal's
//     outcome, and one of another target runs after it;
//   - a redeploy or an install waits in the app's manager and runs once the app
//     is free; a pending one of the same type takes the newest, and every caller
//     gets its outcome; refused while a removal is pending or running, and while
//     the app is busy when its caller asks not to wait;
//   - a backup, a restore, an owner action, a heal, a hand-back or a rebuild is
//     taken now or refused.
// A wait is the app's own: a caller that needs no outcome sends and moves on, so
// one app's wait never holds another. A step of an operation - a redeploy's
// removal and install - runs under that operation, passed as `parent`. In memory
// only: after a restart no operation is in progress.
//
// What acts on an app without being an operation - a pass of the syncthing monitor
// or of the primary election - acts through pass(): not while an operation holds
// the app, nor on what it read before an operation took or released the app, and an
// operation that takes the app down waits for the passes in flight on it. So an
// operation and a pass never act on one app at once, and a pass never acts on a
// reading made before or while an operation changed the app.

const fluxEventBus = require('./fluxEventBus');

// What each operation is called in a refusal.
const OPERATION_NAMES = Object.freeze({
  install: 'installation',
  remove: 'removal',
  redeploy: 'redeploy',
  backup: 'backup',
  restore: 'restore',
  control: 'start, stop or restart',
  heal: 'heal',
  giveup: 'hand-back',
  rebuild: 'container rebuild',
});

class OperationPreemptedError extends Error {
  constructor(key, by) {
    super(`${key}: stopped for its ${by}`);
    this.name = 'OperationPreemptedError';
    this.key = key;
    this.by = by;
  }
}

class OperationRefusedError extends Error {
  constructor(key, holder) {
    super(`Refused: a ${OPERATION_NAMES[holder] || holder} of ${key} is in progress`);
    this.name = 'OperationRefusedError';
    this.key = key;
    this.holder = holder;
  }
}

// key -> { type, owner, token, controller }
const leases = new Map();
// key -> the operations waiting for the app, in the order they run
const queues = new Map();
// key -> [{ target, promise }], the removals pending or running on the app
const removals = new Map();
// told the key and the operation's type of every lease released
const releasedListeners = [];
// awaited once an operation has taken its app, before the operation runs
let beforeRun = null;
let nextToken = 0;
// key -> the count of takes and releases, over every app, when the app was last
// taken or released
const lastTaken = new Map();
let takes = 0;
// key -> the passes in flight on the app
const passesInFlight = new Map();

// A heal is taken by the syncthing monitor inside its own pass on the app, so it
// leaves that pass's reading standing.
const TAKEN_WITHIN_A_PASS = new Set(['heal']);
// The operations that take down what a pass acts on. A rebuild is not one of them:
// it is the reconciler's, run inside a pass of its own that a pass here may be
// waiting for (a start the election asked for and waits on), so the two would wait
// for each other.
const WAITS_FOR_PASSES = new Set(['install', 'remove', 'redeploy']);

/**
 * Takes the app's lease for an operation.
 * @param {string} key The app's name.
 * @param {string} type 'backup' | 'restore' | 'heal' | 'remove' | 'redeploy'.
 * @param {string} owner The taking call site, for diagnostics.
 * @returns {string|null} A release token, or null when another operation holds the app.
 */
function acquire(key, type, owner) {
  if (leases.has(key)) return null;
  nextToken += 1;
  if (!TAKEN_WITHIN_A_PASS.has(type)) {
    takes += 1;
    lastTaken.set(key, takes);
  }
  const token = `lease-${nextToken}`;
  leases.set(key, {
    type, owner, token, controller: new AbortController(),
  });
  return token;
}

/**
 * Releases the app's lease when `token` is the one that took it; any other token
 * releases nothing, so a call that never took the lease cannot drop another's.
 * Publishes app:operationEnded.
 * @param {string} key
 * @param {string|null} token
 * @returns {boolean} Whether a lease was released.
 */
function release(key, token) {
  const lease = leases.get(key);
  if (!lease || !token || lease.token !== token) return false;
  leases.delete(key);
  // What a pass read of the app while the operation ran describes it no better
  // than what it read before the operation began.
  if (!TAKEN_WITHIN_A_PASS.has(lease.type)) {
    takes += 1;
    lastTaken.set(key, takes);
  }
  fluxEventBus.publish('app:operationEnded', { appName: key, operation: lease.type });
  releasedListeners.forEach((listener) => listener(key, lease.type));
  // eslint-disable-next-line no-use-before-define
  startNext(key);
  return true;
}

/**
 * Tells `listener` the app of every lease released and the type of the operation
 * that held it, before the app's next operation starts, until the function it
 * returns is called.
 * @param {function(string, string): void} listener
 * @returns {function(): void} Stops telling `listener`.
 */
function onReleased(listener) {
  releasedListeners.push(listener);
  return () => {
    const at = releasedListeners.indexOf(listener);
    if (at !== -1) releasedListeners.splice(at, 1);
  };
}

/**
 * Sets what each operation waits for once it has taken its app and before it
 * runs. What it rejects with is the operation's outcome.
 * @param {function(string, string): Promise<void>|null} wait Given the app and the operation's type.
 * @returns {function(string, string): Promise<void>|null} The wait it replaces.
 */
function setBeforeRun(wait) {
  const replaced = beforeRun;
  beforeRun = wait;
  return replaced;
}

/**
 * A mark for pass(): taken before reading whatever the pass decides from.
 * @returns {number}
 */
function mark() {
  return takes;
}

/**
 * @param {string} key
 * @param {number} since A mark().
 * @returns {boolean} Whether no operation holds the app, or has taken or released it since the mark.
 */
function freeSince(key, since) {
  return !leases.has(key) && (lastTaken.get(key) ?? 0) <= since;
}

/**
 * Counts work on an app as in flight on it until the work ends, as a pass is. For
 * what a pass begins and leaves running once it has ended: an install, a redeploy
 * or a removal that takes the app waits for it too, so the work must not wait for
 * one of those on its own app. Work that makes the app run asks takingDown first,
 * and does not begin on an app such an operation holds.
 * @param {string} key The app's name.
 * @param {Promise<*>} work
 */
function acting(key, work) {
  const settled = Promise.resolve(work).catch(() => {});
  const inFlight = passesInFlight.get(key) ?? new Set();
  passesInFlight.set(key, inFlight.add(settled));
  settled.then(() => {
    inFlight.delete(settled);
    if (!inFlight.size && passesInFlight.get(key) === inFlight) passesInFlight.delete(key);
  });
}

/**
 * Acts on an app for something that is not an operation. `fn` is not called while
 * an operation holds the app, or when one has taken or released it since `since`: what the
 * caller read of the app before then no longer describes it. While `fn` runs, an
 * install, a redeploy or a removal that takes the app waits for it, so `fn` must
 * not wait for one of those on its own app.
 * @param {string} key The app's name.
 * @param {number} since A mark() taken before the caller read what `fn` decides from.
 * @param {function(): Promise<*>} fn
 * @returns {Promise<{acted: boolean, result?: *}>} `acted` false when `fn` was not called.
 */
async function pass(key, since, fn) {
  if (!freeSince(key, since)) return { acted: false };
  const work = Promise.resolve().then(fn);
  acting(key, work);
  return { acted: true, result: await work };
}

/**
 * What an operation that has taken an app waits for before it runs: the passes in
 * flight on the app, for an operation that takes down what they act on.
 * @param {string} key
 * @param {string} type The operation's type.
 * @returns {Promise<*>|null} null when there is nothing to wait for.
 */
function passesActingOn(key, type) {
  const inFlight = passesInFlight.get(key);
  if (!inFlight?.size || !WAITS_FOR_PASSES.has(type)) return null;
  fluxEventBus.publish('app:operationWaiting', { appName: key, operation: type, for: 'pass' });
  return Promise.all(inFlight);
}

/**
 * Whether an operation that takes down what passes act on holds the app: an install, a
 * redeploy or a removal. Nothing begins on such an app. The operation waits for what
 * was in flight on the app as it took it (passesActingOn), and for nothing begun since.
 * @param {string} key The app's name.
 * @returns {boolean}
 */
function takingDown(key) {
  const lease = leases.get(key);
  return Boolean(lease) && WAITS_FOR_PASSES.has(lease.type);
}

/**
 * @param {string} key
 * @returns {{type: string, owner: string}|null} The operation holding the app, or null.
 */
function get(key) {
  const lease = leases.get(key);
  return lease ? { type: lease.type, owner: lease.owner } : null;
}

function isHeld(key) {
  return leases.has(key);
}

/**
 * @param {string} key
 * @returns {boolean} Whether a removal of the app is pending or running.
 */
function isRemoving(key) {
  return removals.has(key);
}

/**
 * @param {string} type
 * @returns {string[]} The apps an operation of this type holds.
 */
function listByType(type) {
  return [...leases.entries()].filter(([, lease]) => lease.type === type).map(([key]) => key);
}

/**
 * @returns {string[]} The apps an operation is bringing onto this node: an
 *   install, or a redeploy, whose app may have no row while it runs.
 */
function listArriving() {
  return [...leases.entries()]
    .filter(([, lease]) => lease.type === 'install' || lease.type === 'redeploy')
    .map(([key]) => key);
}

/**
 * @returns {string[]} The apps an operation holds.
 */
function listHeld() {
  return [...leases.keys()];
}

/**
 * @param {...string} types
 * @returns {boolean} Whether an operation of any of these types holds an app.
 */
function anyHeldOfType(...types) {
  return [...leases.values()].some((lease) => types.includes(lease.type));
}

/**
 * Asks the operation holding the app to stop: its signal aborts, with an
 * OperationPreemptedError naming `by` as the reason.
 * @param {string} key
 * @param {string} by What it stops for, e.g. 'removal'.
 * @returns {boolean} Whether an operation was asked.
 */
function preempt(key, by) {
  const lease = leases.get(key);
  if (!lease) return false;
  if (!lease.controller.signal.aborted) lease.controller.abort(new OperationPreemptedError(key, by));
  return true;
}

/**
 * The signal of the lease `token` took, aborted when the operation is asked to stop.
 * @param {string} key
 * @param {string} token
 * @returns {AbortSignal|null}
 */
function signalOf(key, token) {
  const lease = leases.get(key);
  return lease && lease.token === token ? lease.controller.signal : null;
}

/**
 * Throws the signal's reason once the operation has been asked to stop. Called
 * by a holder between its steps.
 * @param {AbortSignal|null} signal
 */
function throwIfPreempted(signal) {
  if (signal?.aborted) throw signal.reason;
}

/**
 * Runs `entry` holding the app: takes the app now, calls the entry's newest `fn`
 * once the take is done and what it waits for before running has ended, and
 * settles the entry with what it returns. Publishes app:operationStarted as `fn`
 * is called.
 * @param {string} key
 * @param {object} entry
 */
function start(key, entry) {
  const token = acquire(key, entry.type, entry.owner);
  const op = {
    key, type: entry.type, token, signal: signalOf(key, token),
  };
  (async () => {
    try {
      await null;
      const passes = passesActingOn(key, entry.type);
      if (passes) await passes;
      if (beforeRun) await beforeRun(key, entry.type);
      fluxEventBus.publish('app:operationStarted', { appName: key, operation: entry.type });
      entry.resolve(await entry.fn(op));
    } catch (error) {
      entry.reject(error);
    } finally {
      release(key, token);
    }
  })();
}

/**
 * Starts the app's next waiting operation, when the app is free.
 * @param {string} key
 */
function startNext(key) {
  if (leases.has(key)) return;
  const queue = queues.get(key);
  const next = queue?.shift();
  if (!queue?.length) queues.delete(key);
  if (next) start(key, next);
}

function entryFor(type, fn, owner) {
  const entry = { type, fn, owner };
  entry.promise = new Promise((resolve, reject) => {
    entry.resolve = resolve;
    entry.reject = reject;
  });
  // A caller that sends and moves on reads no outcome; one that awaits still
  // receives the rejection.
  entry.promise.catch(() => {});
  return entry;
}

/**
 * Sends an operation to the app's manager.
 * @param {string} key The app's name.
 * @param {string} type 'install' | 'remove' | 'redeploy' | 'backup' | 'restore' | 'control' | 'giveup' | 'rebuild'.
 * @param {function({key: string, type: string, token: string, signal: AbortSignal}): Promise<*>} fn
 *   The operation. Its `signal` aborts when a removal stops it; it checks
 *   `throwIfPreempted(op.signal)` between its steps.
 * @param {object} [options]
 * @param {string} [options.owner] The calling site, for diagnostics.
 * @param {string} [options.target] What a removal removes - the app, or one of
 *   its components; the app when not given.
 * @param {object} [options.parent] The operation this one is a step of: `fn`
 *   runs under the parent's hold, with the parent's op.
 * @param {boolean} [options.wait] For a redeploy or install: false refuses it
 *   while the app is busy, for a caller whose next round asks again.
 * @param {function({holder: string}): void} [options.onWait] Told when the
 *   operation waits for the app, before it waits.
 * @returns {Promise<*>} What `fn` returns - for a joined removal or a coalesced
 *   redeploy or install, what the operation that ran returns. Rejects with
 *   OperationRefusedError when the rule refuses, and with what `fn` throws.
 */
function submit(key, type, fn, {
  owner = type, target = key, parent = null, onWait = null, wait = true,
} = {}) {
  if (parent) {
    const lease = leases.get(key);
    if (!lease || lease.token !== parent.token) {
      return Promise.reject(new Error(`${key}: a ${type} step of an operation that does not hold the app`));
    }
    try {
      throwIfPreempted(parent.signal);
    } catch (error) {
      return Promise.reject(error);
    }
    return Promise.resolve().then(() => fn(parent));
  }
  const removing = removals.get(key);
  if (removing && type !== 'remove') return Promise.reject(new OperationRefusedError(key, 'remove'));
  const holder = leases.get(key)?.type;

  if (type === 'remove') {
    const same = removing?.find((removal) => removal.target === target);
    if (same) return same.promise;
    const entry = entryFor(type, fn, owner);
    const removal = { target, promise: entry.promise };
    const forget = () => {
      const left = (removals.get(key) || []).filter((each) => each !== removal);
      if (left.length) removals.set(key, left);
      else removals.delete(key);
    };
    entry.promise.then(forget, forget);
    if (removing) {
      // after the removals already sent, which nothing else waits behind
      removing.push(removal);
      queues.set(key, [...(queues.get(key) || []), entry]);
      if (holder && onWait) onWait({ holder });
      startNext(key);
      return entry.promise;
    }
    (queues.get(key) || []).forEach((waiting) => waiting.reject(new OperationRefusedError(key, 'remove')));
    queues.set(key, [entry]);
    removals.set(key, [removal]);
    if (holder) {
      preempt(key, OPERATION_NAMES.remove);
      if (onWait) onWait({ holder });
    }
    startNext(key);
    return entry.promise;
  }

  if (type === 'redeploy' || type === 'install') {
    const queue = queues.get(key) || [];
    if (!wait && holder) return Promise.reject(new OperationRefusedError(key, holder));
    const pending = queue.find((waiting) => waiting.type === type);
    if (pending) {
      pending.fn = fn;
      return pending.promise;
    }
    const entry = entryFor(type, fn, owner);
    queues.set(key, [...queue, entry]);
    if (holder && onWait) onWait({ holder });
    startNext(key);
    return entry.promise;
  }

  if (holder) return Promise.reject(new OperationRefusedError(key, holder));
  const entry = entryFor(type, fn, owner);
  start(key, entry);
  return entry.promise;
}

// Drops every lease and every operation waiting. For tests.
function clear() {
  removals.clear();
  queues.clear();
  leases.clear();
  lastTaken.clear();
  passesInFlight.clear();
}

module.exports = {
  OPERATION_NAMES,
  OperationPreemptedError,
  OperationRefusedError,
  submit,
  acquire,
  release,
  onReleased,
  setBeforeRun,
  mark,
  freeSince,
  pass,
  acting,
  takingDown,
  get,
  isHeld,
  isRemoving,
  listByType,
  listArriving,
  listHeld,
  anyHeldOfType,
  preempt,
  signalOf,
  throwIfPreempted,
  clear,
};
