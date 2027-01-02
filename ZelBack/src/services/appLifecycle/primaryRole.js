const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const operationRegistry = require('../utils/operationRegistry');
const appReconciler = require('../appMonitoring/appReconciler');
const syncthingFolderWrites = require('../appMonitoring/syncthingFolderWrites');
const changes = require('./primaryRoleChanges');
const globalState = require('../utils/globalState');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { HOLDS } = require('../appManagement/dataHolds');
const { PeerComponent } = require('../appMonitoring/peerComponent');

// A single-writer (g:) component's primary role on this node, and the only writer
// of its syncthing folder's type.
//
// Whether this node IS the primary is the reconciler's desired state 'running';
// this holds only a change of role in progress, and orders the two things a change
// is made of - the folder, which syncthing owns, and the container, which the
// reconciler owns. Becoming primary, the folder sends before the container is
// asked to run. Standing down, the container stops before the folder stops
// sending, and the folder is not scanned: what syncthing had not yet scanned is
// discarded.
//
// One change per component at a time. A request to become primary while one is in
// progress, or while this node already is, is refused, so an election pass that
// runs again before the last one's promotion has finished decides nothing new.
//
// The type of a g: folder, by situation. Nothing else sets it: the syncthing
// monitor creates the folder with CREATED_FOLDER_TYPE and never sends a type for
// it again. An r: or s: folder's type is the monitor's; only a safety demotion
// is common to every folder.
//
//   situation                                 | folder                     | container    | action
//   ------------------------------------------+----------------------------+--------------+----------------
//   folder created on this node               | receiveonly                | -            | (monitor)
//   elected primary                           | sendreceive, first         | then running | promote
//   another node elected                      | receiveonly, no scan, last | stopped      | standDown
//   primary runs here, folder receives        | sendreceive                | -            | holdAsPrimary
//   not primary here, folder sends            | receiveonly, scanned       | -            | holdAsStandby
//   not primary here, folder sends, paused    | by who runs it elsewhere   | -            | holdAsStandby
//   its data is held                          | receiveonly, first, no scan| stopped      | demoteForSafety
//   its volume is away                        | receiveonly and paused     | stopped      | pauseForVolumeAway
//   its volume holds none of its data         | its own index dropped      | stopped      | holdForLostVolume
//
// "Scanned" means syncthing confirmed the scan finished; a folder whose scan
// does not finish keeps sending, and the next election pass tries again.
//
// A change of role in progress holds the folder: holdAsPrimary and holdAsStandby
// do nothing during one, and demoteForSafety abandons a promotion before its
// folder sends.

const CREATED_FOLDER_TYPE = 'receiveonly';

const Role = Object.freeze({
  STANDBY: 'standby',
  PROMOTING: 'promoting',
  PRIMARY: 'primary',
  DEMOTING: 'demoting',
});

/**
 * @param {string} identifier `<component>_<app>`, or the app name alone
 * @returns {string} The app's name.
 */
function appOf(identifier) {
  return identifier.split('_')[1] || identifier;
}

function isPrimary(identifier) {
  return appReconciler.committedIdentifiers().includes(identifier);
}

function announce(identifier, from, to, reason) {
  fluxEventBus.publish('primaryRole:changed', {
    identifier, from, to, ...(reason ? { reason } : {}),
  });
}

/**
 * The change of role in progress for a component, or null.
 * @param {string} identifier `<component>_<app>`
 * @returns {string|null} Role.PROMOTING, Role.DEMOTING or null
 */
function inTransition(identifier) {
  return changes.get(identifier)?.state ?? null;
}

/**
 * Resolves once the change of role in progress for a component has ended.
 * @param {string} identifier `<component>_<app>`
 * @returns {Promise<void>}
 */
function whenSettled(identifier) {
  return changes.get(identifier)?.done ?? Promise.resolve();
}

async function sendThenRun(identifier, appId, change) {
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.MASTERSLAVE_BEFORE_START, identifier);
  if (change.standDown) return Role.STANDBY;
  const sending = await syncthingFolderWrites.changeSyncthingFolderType(appId, 'sendreceive', {
    settleMs: syncthingFolderWrites.FOLDER_TYPE_SETTLE_MS,
    abandonIf: () => change.standDown,
  });
  if (change.standDown) {
    await syncthingFolderWrites.changeSyncthingFolderType(appId, 'receiveonly');
    return { to: Role.STANDBY, reason: 'stood down before it ran' };
  }
  if (!sending) {
    log.error(`primaryRole - the folder of ${identifier} could not be made to send; not starting it`);
    return { to: Role.STANDBY, reason: 'the folder did not send' };
  }
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.MASTERSLAVE_BEFORE_RUN, identifier);
  // A stand-down given while this waited for the reconciler's slot is read in
  // it, so the container is never asked to run.
  let outcome;
  try {
    outcome = await appReconciler.setRunningUnlessOperatorStopped(identifier, 'masterSlave primary', { unless: () => change.standDown });
  } catch (error) {
    // an unread lock is not an absent one, and nothing holds the component: its
    // folder stops sending
    log.error(`primaryRole - not starting ${identifier}: ${error.message}`);
    await syncthingFolderWrites.changeSyncthingFolderType(appId, 'receiveonly');
    return { to: Role.STANDBY, reason: 'its operator lock or the hold on its data could not be read' };
  }
  const { RunRequest } = appReconciler;
  if (outcome === RunRequest.WRITTEN) return Role.PRIMARY;
  if (outcome === RunRequest.OPERATOR_STOPPED) {
    // An operator stop given while the folder was turning keeps the component
    // down: it stays held by the lock, its folder sending, until the election
    // decides an operator start.
    return { to: Role.STANDBY, reason: 'its operator stopped it' };
  }
  // its data is held: the outcome is the hold's reason
  if (HOLDS[outcome]) {
    await syncthingFolderWrites.changeSyncthingFolderType(appId, 'receiveonly');
    return { to: Role.STANDBY, reason: HOLDS[outcome].told };
  }
  // Stood down, or another decision was made while it waited: nothing runs it
  // here, so its folder stops sending, and the next election pass decides again.
  await syncthingFolderWrites.changeSyncthingFolderType(appId, 'receiveonly');
  return outcome === RunRequest.STOOD_DOWN || change.standDown
    ? { to: Role.STANDBY, reason: 'stood down before it ran' }
    : { to: Role.STANDBY, reason: 'another decision was made while it waited' };
}

// A stand-down ends an error: FDM names another node that has decided it holds
// the component while this one runs it, so both have been writing it, or are
// about to - a network split, or two nodes starting it at once. The elected
// node's copy is kept. This node's folder receives as soon as its container has
// stopped, unscanned, so what syncthing had not yet scanned is discarded rather
// than sent over the elected copy, and from then on one folder sends. A change it had already
// scanned is in its index, which receiving does not withdraw: it reaches the
// elected copy when the two reconnect.
async function stopThenReceive(identifier, appId) {
  await appReconciler.setControllerDesiredAndWait(identifier, 'stopped', 'masterSlave standby');
  // Docker unreachable and a state it cannot read both answer running: false, and
  // neither is a stopped container.
  const actual = await appReconciler.dockerActual(identifier);
  if (!actual.reachable || actual.indeterminate || actual.running) {
    log.warn(`primaryRole - ${identifier} is not confirmed stopped; its folder keeps sending until it is`);
    return { to: Role.PRIMARY, reason: 'the container is not confirmed stopped' };
  }
  if (!(await syncthingFolderWrites.changeSyncthingFolderType(appId, 'receiveonly'))) {
    return { to: Role.STANDBY, reason: 'the folder still sends: it was not changed' };
  }
  return Role.STANDBY;
}

function begin(identifier, appId, state, from, work) {
  const change = { state, appId, standDown: false };
  changes.set(identifier, change);
  announce(identifier, from, state);
  change.done = work(change)
    .then((outcome) => {
      const { to, reason } = typeof outcome === 'string' ? { to: outcome } : outcome;
      announce(identifier, state, to, reason);
    })
    .catch((error) => {
      log.error(`primaryRole - ${state} ${identifier} failed: ${error.message}`);
      announce(identifier, state, from, error.message);
    })
    .finally(() => changes.end(identifier, change));
  // The election pass that began the change ends before it does, and an operation
  // that takes the app waits for what is in flight on it.
  operationRegistry.acting(appOf(identifier), change.done);
  return change;
}

/**
 * Become the primary of a component: make its folder send, then ask the
 * reconciler to run it. Returns at once; the change runs in the background.
 * @param {string} identifier `<component>_<app>`
 * @param {string} appId Syncthing folder id
 * @returns {boolean} False when a change of role is in progress, this node is
 *   already the primary, or an install, a redeploy or a removal holds the app
 *   (operationRegistry.takingDown), so nothing was begun.
 */
function promote(identifier, appId) {
  if (changes.get(identifier) || isPrimary(identifier)) return false;
  if (operationRegistry.takingDown(appOf(identifier))) return false;
  fluxEventBus.publish('masterSlave:started', { identifier });
  fluxEventBus.count('masterSlave:decision', identifier, 'started');
  const change = begin(identifier, appId, Role.PROMOTING, Role.STANDBY, (promoting) => sendThenRun(identifier, appId, promoting));
  // A stand-down given once the container was asked to run is carried out the
  // moment the promotion ends, so one given at any point of it is honoured.
  change.done.then(() => {
    if (change.standDown && isPrimary(identifier)) standDown(identifier, appId, { running: true });
  });
  return true;
}

/**
 * Stand down as the primary of a component: stop it, then make its folder
 * receive. A promotion in progress is abandoned before it asks for the container;
 * the first stand-down it is given is published as primaryRole:standDownGiven.
 * Returns at once; the change runs in the background.
 * @param {string} identifier `<component>_<app>`
 * @param {string} appId Syncthing folder id
 * @param {object} [opts]
 * @param {boolean} [opts.running] Whether the component's container runs here.
 * @returns {boolean} False when there is nothing to stand down from.
 */
function standDown(identifier, appId, { running = false } = {}) {
  const change = changes.get(identifier);
  if (change?.state === Role.PROMOTING) {
    if (!change.standDown) fluxEventBus.publish('primaryRole:standDownGiven', { identifier });
    change.standDown = true;
    return true;
  }
  if (change) return false;
  if (!running && !isPrimary(identifier)) return false;
  begin(identifier, appId, Role.DEMOTING, Role.PRIMARY, () => stopThenReceive(identifier, appId));
  return true;
}

/**
 * Records a verdict the component's container already shows where this process
 * holds none. Asked first, as an adoption takes the component's reconcile slot.
 * @param {string} identifier `<component>_<app>`
 * @param {'running'|'stopped'} state
 * @param {string} reason
 */
async function adopt(identifier, state, reason) {
  if (appReconciler.hasControllerOpinion(identifier)) return;
  if (await appReconciler.adoptControllerDesired(identifier, state, reason)) {
    fluxEventBus.count('masterSlave:decision', identifier, 'adopted');
  }
}

/**
 * Keeps the folder of the primary running here sending, and records 'running' as
 * the reconciler's desired state where this process holds none: after a FluxOS
 * restart the container runs with no opinion recorded, and the reconciler acts on
 * the component, a pending restart included, only once one is
 * (appReconciler.adoptControllerDesired). Writes nothing while a change of role
 * is in progress, while an intent other than running is recorded, or while a
 * backup or restore holds the app. The folder write may be refused - a volume not mounted - and
 * the adoption is asked for all the same: it records what the container shows.
 * @param {string} identifier `<component>_<app>`
 * @param {string} appId Syncthing folder id
 * @returns {Promise<void>}
 */
async function holdAsPrimary(identifier, appId) {
  if (changes.get(identifier)) return;
  // This node is the primary only while its recorded intent is running; with
  // another recorded (a failed restore's, an unsafe mount's), it is not, and its
  // folder must not send. A backup or restore holds the folder, which alone may
  // resume it.
  if (appReconciler.hasControllerOpinion(identifier) && !isPrimary(identifier)) return;
  if (heldByOperation(identifier)) return;
  await syncthingFolderWrites.changeSyncthingFolderType(appId, 'sendreceive');
  await adopt(identifier, 'running', 'masterSlave primary');
}

/**
 * Whether a backup or restore holds the app a component belongs to. Its folder
 * is paused for the operation, which alone may unpause it.
 * @param {string} identifier `<component>_<app>`, or the app name alone
 * @returns {boolean}
 */
function heldByOperation(identifier) {
  const appName = identifier.slice(identifier.lastIndexOf('_') + 1);
  return globalState.backupInProgress.includes(appName) || globalState.restoreInProgress.includes(appName);
}

/**
 * Keeps the folder of a component this node is not the primary of receiving.
 * A folder found sending is scanned first, so what was written here goes out
 * as this node's own version and the next primary pulls it.
 *
 * A folder found sending and paused is a primary returning from a stop, whose
 * syncthing came back paused: nothing written here since has gone out. It comes
 * back paused after a planned shutdown, which pauses every folder, and wherever
 * syncthing starts with `--paused`: FluxOS starts it so on a legacy node, and the
 * ArcaneOS unit from the release that passes it. An ArcaneOS syncthing started
 * without it after a crash sends before FluxOS runs, and what it sent is not
 * this decision's to discard. What the other holders are doing with the
 * component decides whether it may:
 *
 *   another holder runs it     | discarded: receives, unpaused, in one write,
 *                              | unscanned; the standby revert removes what
 *                              | syncthing had not yet scanned
 *   no other holder runs it    | kept: unpaused, and resumes as primary
 *   one cannot be ruled out,   | stays paused for a later pass
 *   or the caller cannot ask   |
 *
 * What syncthing scanned before the stop is in its index, which receiving does
 * not withdraw: it reaches the other holders once the folder is unpaused.
 *
 * A folder whose app a backup, a restore, an install, a redeploy or a removal holds
 * stays paused. One of the last three that takes the app as the folder is unpaused
 * leaves it unpaused and the component not promoted: the election decides again once
 * the operation ends.
 *
 * A standby whose container is stopped has 'stopped' recorded as the reconciler's
 * desired state where this process holds none, as holdAsPrimary records 'running',
 * before its folder is looked at. Writes nothing while a change of role is in
 * progress or this node is the primary.
 * @param {string} identifier `<component>_<app>`
 * @param {string} appId Syncthing folder id
 * @param {object} [opts]
 * @param {() => Promise<string>} [opts.othersHold] The PeerComponent state of the
 *   other holders.
 * @returns {Promise<void>}
 */
async function holdAsStandby(identifier, appId, { othersHold } = {}) {
  if (changes.get(identifier) || isPrimary(identifier)) return;
  await adopt(identifier, 'stopped', 'masterSlave standby');
  const folder = await syncthingFolderWrites.folderConfig(appId);
  if (folder?.paused && folder.type === 'sendreceive') {
    const others = othersHold ? await othersHold() : PeerComponent.UNKNOWN;
    if (others === PeerComponent.UNKNOWN || heldByOperation(identifier) || operationRegistry.takingDown(appOf(identifier))
      || changes.get(identifier) || isPrimary(identifier)) {
      fluxEventBus.count('primaryRole:returned', identifier, 'heldPaused');
      return;
    }
    if (others === PeerComponent.RUNNING) {
      log.warn(`primaryRole - ${identifier} returned as primary while another holder runs it; its unscanned changes are discarded`);
      const discarded = await syncthingFolderWrites.changeSyncthingFolderType(appId, 'receiveonly', { unpause: true });
      if (discarded) fluxEventBus.publish('primaryRole:returned', { identifier, outcome: 'discarded' });
      return;
    }
    // Its data is held, or whether it is cannot be read: it stays paused, sending
    // nothing, until the hold is released.
    const held = await syncthingFolderWrites.dataHoldReason(appId);
    if (held !== false) {
      fluxEventBus.count('primaryRole:returned', identifier, held ?? 'holdUnread');
      return;
    }
    // It is the component's writer, and no other holder has taken over: it goes
    // on as the primary. Its folder never stops sending, so a peer asking meanwhile
    // reads it holding the component.
    const unpaused = await syncthingFolderWrites.patchFolder(appId, { paused: false });
    if (unpaused?.status !== 'success') return;
    promote(identifier, appId);
    // An operation that takes the app down may have taken it since it was asked above.
    const resumes = inTransition(identifier) === Role.PROMOTING || isPrimary(identifier);
    log.info(`primaryRole - ${identifier} returned as primary and no other holder runs it; ${resumes ? 'it resumes as primary' : 'it is unpaused and not promoted'}`);
    fluxEventBus.publish('primaryRole:returned', { identifier, outcome: resumes ? 'kept' : 'notPromoted' });
    return;
  }
  await syncthingFolderWrites.changeSyncthingFolderType(appId, 'receiveonly', { scanFirst: true });
}

/**
 * Stops a folder sending at once, unscanned: its data is not a copy the other
 * holders should be given. A promotion of its component in progress is
 * abandoned, and its folder does not send. Any folder, g: or r:; the caller
 * holds the container.
 * @param {string} appId Syncthing folder id
 * @returns {Promise<object>} syncthing's response - 404 for a folder it does not know
 */
function demoteForSafety(appId) {
  const promotion = changes.byFolder(appId);
  if (promotion?.state === Role.PROMOTING) promotion.standDown = true;
  return syncthingFolderWrites.patchFolder(appId, { type: 'receiveonly' });
}

/**
 * demoteForSafety for a folder whose volume has gone away: it is paused as well, so no
 * peer takes it for a source of its data, and it is recorded as coming back
 * (syncthingFolderWrites.pauseForVolumeAway). Unpaused once its volume has been looked
 * at. Any folder, in any sync mode; the caller holds the container.
 * @param {string} appId Syncthing folder id
 * @returns {Promise<object>} syncthing's response - 404 for a folder it does not know
 */
function pauseForVolumeAway(appId) {
  const promotion = changes.byFolder(appId);
  if (promotion?.state === Role.PROMOTING) promotion.standDown = true;
  return syncthingFolderWrites.pauseForVolumeAway(appId);
}

/**
 * @param {string} appId Syncthing folder id
 * @returns {boolean} Whether the folder's own index is still to be dropped
 *   (syncthingFolderWrites.owesIndexDrop).
 */
function owesIndexDrop(appId) {
  return syncthingFolderWrites.owesIndexDrop(appId);
}

/**
 * Drops this node's own index of a folder whose volume was found without the data it
 * lists: the folder comes back a receiver that lists nothing
 * (syncthingFolderWrites.dropOwnIndex). A promotion of its component in progress is
 * abandoned. The caller has stored the hold on the component's data first: the finding
 * is made from the index this drops. One that is not dropped is owed (owesIndexDrop).
 * @param {string} appId Syncthing folder id
 * @returns {Promise<boolean>} Whether the index was dropped and the folder put back.
 */
async function dropOwnIndex(appId) {
  const promotion = changes.byFolder(appId);
  if (promotion?.state === Role.PROMOTING) promotion.standDown = true;
  const dropped = await syncthingFolderWrites.dropOwnIndex(appId).catch((error) => ({ status: 'error', data: { message: error.message } }));
  if (dropped?.status !== 'success') {
    log.error(`primaryRole - ${appId} did not come back without its index (${dropped?.data?.message})`);
    return false;
  }
  return true;
}

/**
 * demoteForSafety for a folder whose volume was found without the data its index
 * lists. The component's data is held, the reconciler looks at the component now, and
 * this node's index of the folder is dropped: no peer may take the copy for a source
 * of what it lists. The index is dropped only once the hold is stored. The finding is
 * made from that index, and a copy with neither is a joining copy to whoever looks
 * next: its component would start on the empty volume.
 * @param {string} appId Syncthing folder id
 * @returns {Promise<boolean>} Whether the index was dropped.
 */
async function holdForLostVolume(appId) {
  const stored = await appsRuntimeState.recordVolumeLostItsData(appId);
  appReconciler.enqueue(appId);
  if (!stored) {
    syncthingFolderWrites.oweIndexDrop(appId);
    return false;
  }
  return dropOwnIndex(appId);
}

module.exports = {
  CREATED_FOLDER_TYPE,
  Role,
  promote,
  standDown,
  holdAsPrimary,
  holdAsStandby,
  demoteForSafety,
  pauseForVolumeAway,
  holdForLostVolume,
  dropOwnIndex,
  owesIndexDrop,
  inTransition,
  whenSettled,
};
