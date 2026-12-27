const { AsyncGate } = require('./asyncGate');
const { AsyncLock } = require('./asyncLock');
const operationRegistry = require('./operationRegistry');

// Global state variables for apps service
// These need to be shared across all modules to maintain the original business logic

let masterSlaveAppsRunning = false;
let shutdownInProgress = false;
const daemonReadyGate = new AsyncGate();
const bootContainerStateSettledGate = new AsyncGate();
const bootAppsDecidedGate = new AsyncGate();
// The local database answers FluxOS's commands (databaseHealthService): closed from
// FluxOS's start until it first answers, and on any call it does not answer.
const localDatabaseGate = new AsyncGate('localDatabase');
// The app sync orchestrator has synced the app database since it last missed data.
const appDatabaseSyncedGate = new AsyncGate('appDatabaseSynced');
// Every app message this node took is written to the app database: closed while one
// the database did not write is held to be written again (heldAppMessages).
const appMessagesWrittenGate = new AsyncGate('appMessagesWritten', { open: true });
// The app database is current: synced, and holding every app message this node took.
const appDatabaseGate = new AsyncGate('appDatabase');
function readAppDatabase() {
  if (!appDatabaseSyncedGate.ready) appDatabaseGate.close(appDatabaseSyncedGate.reason ?? 'not synced');
  else if (!appMessagesWrittenGate.ready) appDatabaseGate.close(appMessagesWrittenGate.reason);
  else appDatabaseGate.open('synced, every app message written');
}
appDatabaseSyncedGate.onChange(readAppDatabase);
appMessagesWrittenGate.onChange(readAppDatabase);
const policyReadyGate = new AsyncGate();
// The Docker this node is connected to has been checked for what its apps need of it
// (containerEventsConsumer): closed from FluxOS's start until the first check, and from
// each loss of the connection until the Docker behind the next one is checked.
const dockerCheckedGate = new AsyncGate('dockerChecked');
let appStateAuthoritative = false;
let appSyncState = 'INITIALIZING';
let updateSyncthingRunning = false;
let syncthingAppsFirstRun = true;

// Apps monitored state
let appsMonitored = {};

// Additional state variables for trySpawningGlobalApplication
let fluxNodeWasNotConfirmedOnLastCheck = false;
let firstExecutionAfterItsSynced = true;
let fluxNodeWasAlreadyConfirmed = false;
let spawnerPaused = false;

// Cache and delay lists
const appsToBeCheckedLater = [];
const appsSyncthingToBeCheckedLater = [];
const receiveOnlySyncthingAppsCache = new Map();
const syncthingDevicesIDCache = new Map();
const folderHealthCache = new Map(); // Tracks health status for sync folders (isolation, connectivity issues)

// Pending app updates cache reference - initialized from cacheManager
let pendingAppUpdatesCache = null;

// Running apps cache - tracks app names that have been broadcasted as running
const runningAppsCache = new Set();

// Apps this node has told the network it is removing, by the name the removal
// message carries. An announcement states which apps the node holds, and an app
// whose removal has been broadcast is no longer one of them.
//
// Membership spans the removal: the message goes out before the app's local row is
// deleted, so an announcement built in that window would still name the app and
// re-create the location row the removal had just cleared. Peers apply the two
// messages in arrival order and cannot tell which describes the later state.
//
// Only a removal that tells the network belongs here. A removal whose containers
// are coming straight back - a redeploy - keeps announcing, or its row lapses and
// the app is placed a second time.
//
// In-memory deliberately: a restart ends the removal that entered it, and an entry
// that survived would silence an app nothing is removing any more.
//
// Counted, not a set. A forced removal skips the single-removal guard, so two of
// them can run against one app at once - a surplus trim and an expiry removal, or
// an app and one of its components, which share the name the message carries. The
// first to finish would clear a set outright and hand the announcement back to the
// removal still running.
const departingCounts = new Map();


// Held for the whole of an announcement cycle. It lives here rather than inside
// peerNotification because a removal has to wait on it too, and peerNotification
// already reaches appUninstaller through the reconciler - so the uninstaller
// cannot reach back without a require cycle.
const announceCycle = new AsyncLock();

const departingApps = {
  /**
   * Record that a broadcast removal of this app has begun.
   * @param {string} appName Name the removal message carries.
   * @returns {void}
   */
  enter(appName) {
    departingCounts.set(appName, (departingCounts.get(appName) || 0) + 1);
  },

  /**
   * Record that one broadcast removal of this app has finished.
   * @param {string} appName Name the removal message carries.
   * @returns {void}
   */
  leave(appName) {
    const held = departingCounts.get(appName);
    if (!held) return;
    if (held === 1) departingCounts.delete(appName);
    else departingCounts.set(appName, held - 1);
  },

  /**
   * Whether any broadcast removal of this app is in flight.
   * @param {string} appName Name the removal message carries.
   * @returns {boolean}
   */
  has(appName) {
    return departingCounts.has(appName);
  },

  /**
   * How many apps have a broadcast removal in flight.
   * @returns {number}
   */
  get size() {
    return departingCounts.size;
  },
};

// Apps boot found stopped and whose location records it could not read, so it cannot
// tell whether this node still holds them or the network placed them elsewhere while
// it was down. Until boot reads the records, an app here is not started, elected,
// announced, backed up, restored or torn down to be rebuilt.
//
// Keyed by app name; the value is the hold, so the check deciding an app can tell
// its own hold from a later one under the same name. An app's full uninstall ends
// its hold.
//
// In-memory deliberately: a restart runs the boot check again.
const unconfirmedApps = new Map();

// Containers intentionally stopped by FluxOS — containerEventsConsumer skips die events for these
const stoppingContainers = new Set();

// Containers a backup or restore took down, by docker name: running when the
// operation's hold was set, and held stopped until it is lifted. The node is still
// routed to for them (appQueryService.listRunningApps). Written by the
// reconciler's holdStopped and releaseHold.
const operationStoppedContainers = new Set();

// Syncthing folders this node holds writable (sendreceive), refreshed by the
// syncthing monitor each pass and served to peers that ask before promoting a
// folder of their own. Kept here rather than read from syncthing per request:
// the route is unauthenticated, and an on-demand read would be an amplifier into
// syncthing on a node any peer can reach.
//
// null until the monitor's first validated read, and a Set from then on. "I hold
// nothing writable" and "I have not looked yet" are the same empty set but
// opposite answers to a peer deciding whether to promote, so they must not be the
// same value: a node that IS holding a folder would otherwise read as free, and
// the peer would promote alongside it. On a booting node that pass is not
// immediate, and a fleet-wide restart puts every holder of an app in the state at
// once. Same null-is-no-opinion convention appReconciler's controllerDesired uses.
let promotedFolderIds = null;

// The folders this process has written, or found, receiving, and has not since
// written or found sending (syncthingFolderWrites). An `s:` component is not started
// while its own folder is here (appReconciler): what its volume holds is the syncthing
// monitor's to decide first. A folder syncthing does not have yet is in neither set.
const receivingFolderIds = new Set();

// Where each receive-only folder of an installed app stands in telling peers what this
// node holds of it: folderId -> a state from appMonitoring/folderStates. Peers read it
// before promoting one of their own, so that the node with the data wins rather than
// the node with the lowest address.
const folderStates = new Map();
// What each folder this node sends holds in the cluster's index, in file bytes, as the
// monitor pass last read it: folderId -> bytes. Peers read it to tell a writable copy
// holding nothing from one they have not heard from yet.
const publishedFileBytes = new Map();

// This node's place in deciding which holder seeds a folder at a cold start:
// folderId -> { stage, bytes, newestModified }. `intent` while this node is elected,
// `deciding` while it reads its peers before seeding, `decided` once it seeds. Peers
// read it before they seed, so two holders that can reach each other never both seed
// - see the seed decision in syncthingFolderStateMachine.
const seedMarks = new Map();


// Cache references - these will be initialized from cacheManager
let spawnErrorsLongerAppCache = null;
let trySpawningGlobalAppCache = null;

// Initialize cache references - this must be called after cacheManager is ready
function initializeCaches(cacheManager) {
  if (cacheManager && cacheManager.appSpawnErrorCache && cacheManager.appSpawnCache) {
    spawnErrorsLongerAppCache = cacheManager.appSpawnErrorCache;
    trySpawningGlobalAppCache = cacheManager.appSpawnCache;
    ({ pendingAppUpdatesCache } = cacheManager);
  }
}

module.exports = {
  // State getters/setters
  // Set by the graceful shutdown path and never cleared: the process exits at the
  // end of it. From then on no container starts and no decider acts, so what the
  // shutdown stops and drains stays stopped and drained.
  get shutdownInProgress() { return shutdownInProgress; },
  setShutdownInProgressTrue() { shutdownInProgress = true; },

  get masterSlaveAppsRunning() { return masterSlaveAppsRunning; },
  set masterSlaveAppsRunning(value) { masterSlaveAppsRunning = value; },

  get daemonReady() { return daemonReadyGate.ready; },
  set daemonReady(value) { if (value) daemonReadyGate.open(); else daemonReadyGate.close(); },
  waitForDaemonReady() { return daemonReadyGate.wait(); },

  get bootContainerStateSettled() { return bootContainerStateSettledGate.ready; },
  set bootContainerStateSettled(value) { if (value) bootContainerStateSettledGate.open(); else bootContainerStateSettledGate.close(); },
  waitForBootContainerStateSettled() { return bootContainerStateSettledGate.wait(); },

  // Boot has decided which installed apps this node runs; set before flux-upnpd is
  // given their ports, which boot's deadline does not wait on.
  get bootAppsDecided() { return bootAppsDecidedGate.ready; },
  set bootAppsDecided(value) { if (value) bootAppsDecidedGate.open(); else bootAppsDecidedGate.close(); },
  waitForBootAppsDecided() { return bootAppsDecidedGate.wait(); },

  get localDatabase() { return localDatabaseGate; },
  get appDatabase() { return appDatabaseGate; },
  get appDatabaseSynced() { return appDatabaseSyncedGate; },
  get dockerChecked() { return dockerCheckedGate; },
  get appMessagesWritten() { return appMessagesWrittenGate; },

  // Whether this node may act on the network policy: it holds a verified bundle AND has
  // established that no peer it can reach is ahead of it. Written only by policyStore,
  // which derives it from that pair.
  //
  // The distinction is the point: an unread policy and an empty one give every lookup the
  // same answer, and acting on it is how a node fills itself with apps it must not host
  // and then has them uninstalled from under it. Holding a bundle is not enough on its
  // own - one off disk is whatever this node last had, and the documents in it decide who
  // may host what.
  //
  // What waits on it is anything that would JUDGE an app - whether it may be hosted, run
  // or pulled here - and anything that would destroy one it then has to rebuild. A node
  // that cannot judge is not refusing a particular app; it is not yet in a position to
  // answer about any of them, which is a fact about the node and is what the caller needs
  // told. Nothing else waits: serving the API, keeping containers running and removing an
  // app outright all work without it.
  get policyReady() { return policyReadyGate.ready; },
  set policyReady(value) { if (value) policyReadyGate.open(); else policyReadyGate.close(); },
  waitForPolicyReady() { return policyReadyGate.wait(); },

  // Whether this node's ephemeral app-state store is worth another node's
  // survey: its own state sync completed, or it has spent the block timer
  // taking live broadcasts. NOT appDatabase, which is about globalAppsInformation
  // and a different set of collections entirely.
  //
  // It lives here rather than being read off the orchestrator because the only
  // caller is the sync responder, and fluxCommunicationMessagesSender reaching
  // back into appSyncOrchestrator is a cycle. The orchestrator owns the value
  // and mirrors it; nothing else writes it.
  get appStateAuthoritative() { return appStateAuthoritative; },
  set appStateAuthoritative(value) { appStateAuthoritative = Boolean(value); },

  // The app sync orchestrator's state (INITIALIZING, SYNCING, READY, DEGRADED,
  // RESYNCING), for readers that cannot require the orchestrator without a
  // cycle. The orchestrator owns the value and mirrors it; nothing else writes it.
  get appSyncState() { return appSyncState; },
  set appSyncState(value) { appSyncState = value; },

  get updateSyncthingRunning() { return updateSyncthingRunning; },
  set updateSyncthingRunning(value) { updateSyncthingRunning = value; },

  get syncthingAppsFirstRun() { return syncthingAppsFirstRun; },
  set syncthingAppsFirstRun(value) { syncthingAppsFirstRun = value; },

  // The apps a backup or a restore holds, as frozen snapshots of the operation
  // registry, which alone takes and releases an app (operationRegistry.js).
  get backupInProgress() { return Object.freeze(operationRegistry.listByType('backup')); },
  get restoreInProgress() { return Object.freeze(operationRegistry.listByType('restore')); },
  // The apps any operation holds, as a frozen snapshot of the operation registry.
  get heldApps() { return Object.freeze(operationRegistry.listHeld()); },

  get appsMonitored() { return appsMonitored; },
  set appsMonitored(value) { appsMonitored = value; },

  // Additional state getters/setters
  get fluxNodeWasNotConfirmedOnLastCheck() { return fluxNodeWasNotConfirmedOnLastCheck; },
  set fluxNodeWasNotConfirmedOnLastCheck(value) { fluxNodeWasNotConfirmedOnLastCheck = value; },

  get firstExecutionAfterItsSynced() { return firstExecutionAfterItsSynced; },
  set firstExecutionAfterItsSynced(value) { firstExecutionAfterItsSynced = value; },

  get fluxNodeWasAlreadyConfirmed() { return fluxNodeWasAlreadyConfirmed; },
  set fluxNodeWasAlreadyConfirmed(value) { fluxNodeWasAlreadyConfirmed = value; },

  get spawnerPaused() { return spawnerPaused; },
  set spawnerPaused(value) { spawnerPaused = value; },

  get appsToBeCheckedLater() { return appsToBeCheckedLater; },
  get appsSyncthingToBeCheckedLater() { return appsSyncthingToBeCheckedLater; },
  get receiveOnlySyncthingAppsCache() { return receiveOnlySyncthingAppsCache; },
  get promotedFolderIds() { return promotedFolderIds; },
  get receivingFolderIds() { return receivingFolderIds; },
  set promotedFolderIds(ids) { promotedFolderIds = ids; },
  get folderStates() { return folderStates; },
  get publishedFileBytes() { return publishedFileBytes; },
  get seedMarks() { return seedMarks; },
  get syncthingDevicesIDCache() { return syncthingDevicesIDCache; },
  get folderHealthCache() { return folderHealthCache; },
  get runningAppsCache() { return runningAppsCache; },
  get departingApps() { return departingApps; },
  get unconfirmedApps() { return unconfirmedApps; },
  get announceCycle() { return announceCycle; },
  get stoppingContainers() { return stoppingContainers; },
  get operationStoppedContainers() { return operationStoppedContainers; },

  get spawnErrorsLongerAppCache() { return spawnErrorsLongerAppCache; },
  set spawnErrorsLongerAppCache(value) { spawnErrorsLongerAppCache = value; },

  get trySpawningGlobalAppCache() { return trySpawningGlobalAppCache; },
  set trySpawningGlobalAppCache(value) { trySpawningGlobalAppCache = value; },

  // Clear functions
  clearAppsMonitored() { appsMonitored = {}; },
  setAppsMonitored(value) { appsMonitored = value; },

  // Cache initialization
  initializeCaches,

  // Pending app updates cache
  get pendingAppUpdatesCache() { return pendingAppUpdatesCache; },

  /**
   * Queue an update message that arrived before registration was stored.
   * Uses TTL cache - entries automatically expire after 30 minutes. One message
   * is queued once, whichever peers send it.
   * @param {string} appName - The app name
   * @param {object} message - The raw update message to queue
   * @param {number} height - The blockchain height of the update
   * @param {function(): void} [release] Gives back the place an unpaid update
   *   holds in its sender's allowance; called once the update leaves the queue,
   *   whether replayed, cleared, expired or evicted.
   */
  queuePendingUpdate(appName, message, height, release) {
    if (!pendingAppUpdatesCache) {
      release?.();
      return;
    }
    const updates = pendingAppUpdatesCache.get(appName) || [];
    if (updates.some((queued) => queued.message.hash === message.hash)) {
      release?.();
      return;
    }
    updates.push({ message, height, release });
    // Keep sorted by height ascending
    updates.sort((a, b) => a.height - b.height);
    pendingAppUpdatesCache.set(appName, updates);
  },

  /**
   * Get pending updates for an app and remove them from the cache. Each holds
   * its place in its sender's allowance until the caller calls its `release`.
   * @param {string} appName - The app name
   * @returns {Array<{ message, height, release?: function(): void }>} The pending
   *   updates sorted by height
   */
  getPendingUpdates(appName) {
    if (!pendingAppUpdatesCache) return [];
    const pending = pendingAppUpdatesCache.get(appName);
    if (!pending || pending.length === 0) {
      return [];
    }
    // Handed to the caller, which releases them: removing the cache entry does not.
    pending.forEach((queued) => { queued.handedOver = true; });
    pendingAppUpdatesCache.delete(appName);
    return pending;
  },

  /**
   * Clear all pending updates for an app (e.g., after a failed update).
   * @param {string} appName - The app name
   */
  clearPendingUpdates(appName) {
    if (!pendingAppUpdatesCache) return;
    pendingAppUpdatesCache.delete(appName);
  },
};
