// Resource admission for operations that put an app on the node. Installs of
// different apps run at once, so a check of the node's free cpu, ram and disk and
// the claim on what it found free are one step: admit() runs the check and records
// the app's footprint as a reservation under a node-wide lock, and every check
// counts the reservations. An app holding a reservation is counted once, at the
// larger of it and its row: a redeploy's row is gone between its teardown and its
// reinstall, and its reservation keeps the room; an update to less still has what
// its row describes until it writes the new one. A reservation lasts until the
// operation holding the app ends, and onFreed tells of its end; the lock
// is released when its check ends. Nothing is released on a timer. In memory only:
// after a restart no operation is in progress.
//
// An operation is admitted once. Its later steps are admitted by the reservation
// that covers them, unchecked: after a teardown there is no refusing the app.

const operationRegistry = require('./operationRegistry');

// app name -> its footprint (hwRequirements.appFootprint)
const reservations = new Map();
// told the app of every reservation dropped
const freedListeners = [];
// the end of the last admission queued, which the next one runs after
let tail = Promise.resolve();

/**
 * Runs `fn` alone among admissions: the next one starts when this one settles.
 * @param {function(): Promise<*>} fn
 * @returns {Promise<*>} What `fn` returns.
 */
function withLock(fn) {
  const run = tail.then(() => fn());
  tail = run.catch(() => {});
  return run;
}

function covers(reservation, needed) {
  return ['cpu', 'ram', 'hdd', 'components'].every((resource) => reservation[resource] >= needed[resource]);
}

/**
 * Checks the node has room for an app and reserves it, as one step among
 * admissions. An app whose reservation already covers the footprint is admitted
 * without the check. The check leaves the app's own row and reservation out, so an
 * app already counted is checked by what it will take, not what it takes now. Only
 * an operation holding the app reserves: called outside one, it checks alone.
 * @param {string} appName
 * @param {function(): Promise<void>} check The node's resource check for the app,
 *   leaving `appName` out; rejects when the app does not fit.
 * @param {function(): Promise<{cpu: number, ram: number, hdd: number, components: number}>} footprint
 *   What the app reserves.
 * @returns {Promise<void>} Rejects with the check's reason, reserving nothing.
 */
function admit(appName, check, footprint) {
  return withLock(async () => {
    const needed = await footprint();
    const reservation = reservations.get(appName);
    if (reservation && covers(reservation, needed)) return;
    await check();
    if (operationRegistry.isHeld(appName)) reservations.set(appName, needed);
  });
}

/**
 * @returns {Map<string, {cpu: number, ram: number, hdd: number, components: number}>} The apps holding a
 *   reservation and what each holds.
 */
function reserved() {
  return new Map(reservations);
}

function release(appName) {
  if (reservations.delete(appName)) freedListeners.forEach((listener) => listener(appName));
}

/**
 * Tells `listener` the app of every reservation dropped, once it no longer counts.
 * @param {function(string): void} listener
 */
function onFreed(listener) {
  freedListeners.push(listener);
}

// Drops every reservation. For tests.
function clear() {
  reservations.clear();
  tail = Promise.resolve();
}

operationRegistry.onReleased(release);

module.exports = {
  admit,
  reserved,
  release,
  onFreed,
  clear,
};
