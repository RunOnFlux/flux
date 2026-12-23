// A g: primary cut off from the network stops itself before a standby may take
// its place.
//
// The trigger is this node's own peer set. A full cut drops every FluxOS peer on
// its ping timeout at once, and the fall below appSyncDegradedThreshold, having
// been at appSyncPeerThreshold, does not happen on a node that still reaches the
// network. On that edge every app whose g: components run here is fenced:
//
//   1. its folders are paused: nothing written here can reach another holder,
//      however the link comes back;
//   2. the app is marked fenced in its runtime record, which the reconciler
//      reads as stopped, across a FluxOS restart;
//   3. its g: components are asked to stop.
//
// A standby counts a silent primary as free only after silentPrimaryWaitMs
// (peerComponent), by which time a primary that lost its peers has fenced.
//
// A fenced app is released by the election (gate) once the peer set is back
// above the threshold: when another holder runs the app, its folders are dropped
// and come back receiving the new primary's data (folderGeneration.resetFolders);
// when none does, they are unpaused as they were, and the copy goes back through
// the election keeping what it wrote. While no holder can be asked, it stays
// fenced.
//
// Limits. Each holder decides from what it alone can see, so after a second fault
// these decisions can be wrong:
//   - a copy released while another holder runs the app is emptied at once; if
//     that holder is lost before this copy has pulled from it, no reachable node
//     holds the app's data;
//   - the release counts any running holder, a replaced primary of an older
//     generation included, so a copy holding a newer generation's writes can stand
//     down for it;
//   - a copy released while no holder runs the app keeps its folder sending, so a
//     write it had not scanned can reach a take-over it joins later.
// FluxOS v9 replaces these local decisions with a grant from a quorum of the
// app's holders.

const config = require('config');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appReconciler = require('../appMonitoring/appReconciler');
const syncthingFolderWrites = require('../appMonitoring/syncthingFolderWrites');
const { PeerComponent } = require('../appMonitoring/peerComponent');
const primaryRole = require('./primaryRole');
const folderGeneration = require('./folderGeneration');

const Gate = Object.freeze({
  // the election decides the app this pass
  ELECT: 'elect',
  // the election leaves the app as it is this pass
  HOLD: 'hold',
});

// appName -> [{ identifier, appId }]: the g: components of each installed app,
// as the election last read them (decrypted where the spec is enterprise).
const gMembers = new Map();

let peers = null;

/**
 * Records the g: components of an app, as the election reads them each pass.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 */
function noteMembers(appName, members) {
  gMembers.set(appName, members.map(({ identifier, appId }) => ({ identifier, appId })));
}

/**
 * Drops apps no longer installed.
 * @param {Set<string>} installed App names.
 */
function forgetOthers(installed) {
  [...gMembers.keys()].filter((name) => !installed.has(name)).forEach((name) => gMembers.delete(name));
}

/**
 * Whether this node's peer set has collapsed: below appSyncDegradedThreshold, or
 * not yet watched.
 * @returns {boolean}
 */
function peerSetCollapsed() {
  if (!peers) return true;
  return peers.peerCount() < config.fluxapps.appSyncDegradedThreshold;
}

/**
 * Whether the peer set is back above appSyncPeerThreshold.
 * @returns {boolean}
 */
function peerSetHealthy() {
  return Boolean(peers?.isAboveThreshold());
}

async function runsHere(identifier) {
  if (primaryRole.isPrimary(identifier)) return true;
  const actual = await appReconciler.dockerActual(identifier);
  return actual.running === true;
}

/**
 * Fences one app: pauses every g: folder, marks the app, stops its g: components.
 * Each step is attempted whatever the one before it answered: a folder that did
 * not pause is still a component that must not run.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 */
async function fenceApp(appName, members) {
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.FENCE_BEFORE_APPLY, appName);
  const unpaused = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const { appId } of members) {
    // eslint-disable-next-line no-await-in-loop
    const response = await syncthingFolderWrites.patchFolder(appId, { paused: true }).catch((error) => ({ status: 'error', data: { message: error.message } }));
    if (response?.status !== 'success' && response?.data?.httpStatus !== 404) unpaused.push(appId);
  }
  let marked = true;
  try {
    await appsRuntimeState.setFenced(appName);
  } catch (error) {
    marked = false;
    log.error(`cutoffFence - ${appName}: the fence could not be recorded, so a FluxOS restart would not keep it: ${error.message}`);
  }
  members.forEach(({ identifier }) => appReconciler.setControllerDesired(identifier, 'stopped', 'fenced: this node lost its peer set'));
  if (unpaused.length) log.error(`cutoffFence - ${appName}: ${unpaused.join(', ')} could not be paused`);
  log.warn(`cutoffFence - ${appName}: this node lost its peer set while running its g: components; fenced ${members.map(({ identifier }) => identifier).join(', ')}`);
  fluxEventBus.publish('fence:applied', {
    appName, identifiers: members.map(({ identifier }) => identifier), unpaused, marked,
  });
}

/**
 * Fences every app with a g: component running here.
 * @returns {Promise<string[]>} The apps fenced.
 */
async function fenceRunning() {
  const fenced = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const [appName, members] of gMembers) {
    // eslint-disable-next-line no-await-in-loop
    const running = await Promise.all(members.map(({ identifier }) => runsHere(identifier).catch(() => true)));
    if (!running.some(Boolean)) continue;
    // eslint-disable-next-line no-await-in-loop
    await fenceApp(appName, members);
    fenced.push(appName);
  }
  return fenced;
}

function onCollapse(count, { deliberate } = {}) {
  // This node dropped its peers itself (lost confirmation): it still reaches the
  // network, and its holders still reach it.
  if (deliberate) return;
  log.warn(`cutoffFence - the peer set fell to ${count}; fencing the g: components running here`);
  fenceRunning().catch((error) => log.error(`cutoffFence - fencing failed: ${error.message}`));
}

/**
 * Starts watching the peer set.
 * @param {object} injected
 * @param {function(string, function): void} injected.onPeerEvent
 * @param {function(string, function): void} injected.offPeerEvent
 * @param {function(): boolean} injected.isAboveThreshold
 * @param {function(): number} injected.peerCount
 */
function start(injected) {
  if (peers) return;
  peers = injected;
  peers.onPeerEvent('peersBelowThreshold', onCollapse);
}

function stop() {
  if (!peers) return;
  peers.offPeerEvent('peersBelowThreshold', onCollapse);
  peers = null;
}

/**
 * Pauses again any folder of a fenced app found unpaused: a write made from a
 * read taken before the fence carries the folder's old state.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 */
async function keepPaused(appName, members) {
  // eslint-disable-next-line no-restricted-syntax
  for (const { identifier, appId } of members) {
    // eslint-disable-next-line no-await-in-loop
    const folder = await syncthingFolderWrites.folderConfig(appId).catch(() => null);
    if (folder && folder.paused !== true) {
      log.warn(`cutoffFence - ${appName}: ${appId} was found unpaused while fenced; pausing it again`);
      fluxEventBus.count('masterSlave:decision', identifier, 'fenceRepaused');
      // eslint-disable-next-line no-await-in-loop
      await syncthingFolderWrites.patchFolder(appId, { paused: true }).catch(() => {});
    }
  }
}

/**
 * Releases a fenced app once its holders can be asked.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 * @param {function(): Promise<string>} othersHold What the other holders do with the app.
 * @returns {Promise<string>} A Gate.
 */
async function release(appName, members, othersHold) {
  const others = await othersHold();
  if (others === PeerComponent.UNKNOWN) {
    log.info(`cutoffFence - ${appName} stays fenced: whether another holder runs it cannot be told yet`);
    return Gate.HOLD;
  }
  if (others === PeerComponent.RUNNING) {
    // What this copy scanned before its folder paused is in the folder's sync
    // records, and would win over the running holder's once sent: the folder is
    // dropped and comes back receiving, its own changes reverted.
    await appsRuntimeState.clearFenced(appName);
    if (!(await folderGeneration.resetFolders(appName, members))) {
      await appsRuntimeState.setFenced(appName);
      return Gate.HOLD;
    }
    log.info(`cutoffFence - ${appName}: another holder runs it; this copy takes its data and drops its own`);
    fluxEventBus.publish('fence:released', { appName, outcome: 'discarded' });
    return Gate.HOLD;
  }
  const unpaused = await Promise.all(members.map(({ appId }) => syncthingFolderWrites.patchFolder(appId, { paused: false })));
  if (!unpaused.every((response) => response?.status === 'success')) return Gate.HOLD;
  await appsRuntimeState.clearFenced(appName);
  log.info(`cutoffFence - ${appName}: no other holder runs it; this copy keeps what it wrote and is elected as before`);
  fluxEventBus.publish('fence:released', { appName, outcome: 'kept' });
  return Gate.ELECT;
}

/**
 * What the election may do with an app this pass. A fenced app is held until the
 * peer set is back and its release has decided; any app is held while the peer
 * set is collapsed, so no g: component starts on a node cut off from the network.
 * Holds when the fence cannot be read.
 * @param {string} appName
 * @param {Array<{identifier: string, appId: string}>} members
 * @param {function(): Promise<string>} othersHold
 * @returns {Promise<string>} A Gate.
 */
async function gate(appName, members, othersHold) {
  let fenced;
  try {
    fenced = await appsRuntimeState.fencedOf(appName);
  } catch (error) {
    log.warn(`cutoffFence - ${appName}: its fence could not be read, not elected this pass: ${error.message}`);
    return Gate.HOLD;
  }
  if (!fenced) {
    if (!peerSetCollapsed()) return Gate.ELECT;
    fluxEventBus.count('masterSlave:decision', members[0]?.identifier ?? appName, 'peerSetCollapsed');
    return Gate.HOLD;
  }
  if (!peerSetHealthy()) {
    fluxEventBus.count('masterSlave:decision', members[0]?.identifier ?? appName, 'fenced');
    await keepPaused(appName, members);
    return Gate.HOLD;
  }
  let gate;
  try {
    gate = await release(appName, members, othersHold);
  } catch (error) {
    log.warn(`cutoffFence - ${appName}: release failed, stays fenced: ${error.message}`);
    gate = Gate.HOLD;
  }
  if (gate === Gate.HOLD && await appsRuntimeState.fencedOf(appName).catch(() => true)) await keepPaused(appName, members);
  return gate;
}

module.exports = {
  Gate,
  start,
  stop,
  noteMembers,
  forgetOthers,
  fenceRunning,
  gate,
  peerSetCollapsed,
  peerSetHealthy,
};
