const config = require('config');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const dbHelper = require('../dbHelper');
const serviceHelper = require('../serviceHelper');
const dockerService = require('../dockerService');
const nodeDosState = require('../nodeDosState');
const volumeService = require('../utils/volumeService');
const mountParser = require('../utils/mountParser');
const globalState = require('../utils/globalState');
const { Edge } = require('../utils/asyncGate');
const operationRegistry = require('../utils/operationRegistry');
const appInspector = require('../appManagement/appInspector');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { DataHold } = require('../appManagement/dataHolds');
const appQueryService = require('../appQuery/appQueryService');
const containerHealthMonitor = require('./containerHealthMonitor');
const appUninstaller = require('../appLifecycle/appUninstaller');
const sharedVolumes = require('../appLifecycle/sharedVolumes');
const unusableVolume = require('../appLifecycle/unusableVolume');
const appTamperingDetectionService = require('../appTamperingDetectionService');
const { localAppsInformation } = require('../utils/appConstants');

// The single, level-based actuator for app containers. Every trigger (docker
// die event, stream reconnect, hourly tick, boot, post-install, and the
// masterSlave/syncthing deciders) just enqueues a component identifier; one
// reconcile per identifier drives the actual Docker state toward the desired
// state. Backup and restore stop and release through it (holdStopped,
// releaseHold); install, removal
// and redeploy still actuate a container they are constructing, and the reconciler
// stands aside while they hold it (isManagedElsewhere). It also force-removes and
// recreates a container that came up detached from its own docker network (a
// stale libnetwork endpoint), which a start alone cannot fix.
//
// Desired state inputs:
//   operatorStopped (durable, appsRuntimeState) - user lock, wins over all.
//   dataHold (durable, appsRuntimeState)        - its data on this node is not the app's:
//                                                 a restore began replacing it and did not
//                                                 finish, or its volume lost it.
//   operationDesired (in-memory, below)         - a backup or restore holding it stopped.
//   controllerDesired (in-memory, below)        - election/sync output for g:/r:.
//   leavingCopies     (in-memory, below)        - a copy being handed back, any mode.
//   volumesCatchingUp (sharedVolumes)           - a volume of another component it mounts
//                                                 has yet to catch up here: not started, not stopped.
//   restart policy + actual exit code           - Docker-like restart policy.

// id -> 'running' | 'stopped'. In-memory: re-derived from live truth (FDM
// election + real syncthing sync state) by the deciders each cycle, so it is
// intentionally NOT persisted (a stale election after a reboot must not act).
//
// Every set and delete counts in `writes`, which is never reset. Some writers
// write at once and some await first (a lock read, docker); one that awaits
// compares the count it read before its awaits with the count after, and writes
// nothing when another writer spoke meanwhile (writeIfUnchanged).
const opinions = new Map();
const opinionWrites = new Map();
const controllerDesired = {
  get: (identifier) => opinions.get(identifier),
  has: (identifier) => opinions.has(identifier),
  forEach: (fn) => opinions.forEach(fn),
  writes: (identifier) => opinionWrites.get(identifier) ?? 0,
  set(identifier, state) {
    opinions.set(identifier, state);
    opinionWrites.set(identifier, this.writes(identifier) + 1);
  },
  delete(identifier) {
    opinions.delete(identifier);
    opinionWrites.set(identifier, this.writes(identifier) + 1);
  },
};

// Identifiers of copies an attempt to hand back holds stopped (leavingCopy). In
// memory, as the attempt is: a FluxOS restart forgets both, and the copy runs.
const leavingCopies = new Set();

// The s: components left unstarted until the syncthing monitor has passed once since
// FluxOS started (effectiveDesiredRunning).
const awaitingFirstFolderRead = new Set();

// id -> 'stopped'. A backup or restore that needs the container down while it
// works on the volume, set by holdStopped and cleared by releaseHold. In memory, as the
// operation is: a FluxOS restart ends both, and the component goes back to what
// the other inputs say.
const operationDesired = new Map();

// id -> promise of the pass (or intent write) currently holding this key. A Map
// rather than a Set so a caller can WAIT for the holder: applyIntent below needs
// to know when a pass has finished, not merely that one is running.
const inFlight = new Map(); // per-key single-flight
const dirty = new Set(); // ids re-requested while in flight -> reconcile again
const bootPending = new Set(); // ids enqueued while passes are held: before the boot gate opened, or for the database
const backoffTimers = new Map(); // id -> scheduled retry timeout
const unhandledFailures = new Map(); // id -> consecutive passes that threw
let stopped = false; // set by stop(): nothing is enqueued or retried until start()
// Set when the local database's loss is confirmed, and the apps are stopped for it:
// no pass runs until the app database is current again, so nothing starts an app
// before what the node holds of its apps is synced.
let heldForDatabase = false;
let stopDatabaseWatch = null;
let stopReleaseWatch = null;
let stopServiceWatch = null;

// while an install/remove/redeploy/backup/restore or a deliberate stop owns a
// container, defer and re-check shortly (the operation also re-enqueues on
// completion, so this is just a backstop)
const MANAGED_RETRY_MS = 5000;

// How many consecutive passes may throw before the component is left to the
// hourly sweep. A pass that throws is by definition one whose failure nobody
// anticipated: every failure this file expects returns after deciding either to
// pace a retry (a transient fault) or deliberately not to (an invalid spec, which
// no retry can fix). An unhandled throw made neither decision, so it reached the
// sweep - and with the operator's stop now actuated here rather than inline, a
// container could keep running for an hour after a stop reported success.
// Retrying is safe because a pass is level-based: it re-derives desired against
// actual rather than resuming half-finished work. The bound is what keeps a
// permanent fault from becoming a five-second log loop forever.
const UNHANDLED_FAILURE_RETRIES = 3;

// How often a volume that did not mount is tried again, when its app is neither repaired nor given
// up for it: what stands in the way is the node's own trouble, or FluxOS's own work, and may pass.
const VOLUME_MOUNT_RETRY_MS = 30 * 1000;

// identifiers whose missing backing image was already recorded as a tampering
// event, so the paced retries don't re-record it every cycle
// The volume fault already recorded for a component, so a retry every few
// seconds does not re-record one a minute. Keyed by fault as well as
// component: an image that goes missing and an image that is replaced are
// different events, and noting one must not swallow the other.
const volumeFaultNoted = new Map();

// id -> { count, retryAt } of the full repairs of its volume that did not finish, one after
// another, and when the next may start (monotonicMs). In memory: after a FluxOS restart the count
// starts again, which costs a few more tries and never an app.
const unfinishedRepairs = new Map();
// The waits between those tries. One repair that did not finish is not enough to give an app up: a
// shortage of memory passes, and the next try makes the volume whole. A failing disk does not pass,
// and the app is down meanwhile, so the waits are minutes and the tries end.
const VOLUME_REPAIR_RETRY_MS = config.fluxapps.volumeRepairRetryMs;
// Not for the last copy of synced data, which giving the app up would delete for every holder. It is
// tried again at this wait for as long as it takes, and no other holder starts the app without it.
const LAST_COPY_REPAIR_RETRY_MS = config.fluxapps.lastCopyRepairRetryMs;

/**
 * How long a volume whose repair did not finish waits for its next try.
 * @param {number} count The tries that did not finish.
 * @param {boolean} lastCopy Whether the volume holds the last copy of synced data.
 * @returns {number|null} null when it is not tried again.
 */
function repairWaitMs(count, lastCopy) {
  return VOLUME_REPAIR_RETRY_MS[count - 1] ?? (lastCopy ? LAST_COPY_REPAIR_RETRY_MS : null);
}

// A running container attached to NO network (a stale libnetwork endpoint left
// by an earlier failed start) is healed by recreating it (force-remove + fresh
// create; a plain start reuses the broken endpoint, and `network connect` does
// not restore published host ports). The remove is destructive, so it is guarded:
//
//   - Confirmed in-pass: on first sight of the detached state we settle, then
//     re-inspect, and only act if it is still detached. Counting observations
//     across reconciles would not do this - two reconciles can run back-to-back
//     (a die event lands while the sweep's pass is in flight, and the workqueue
//     re-runs the id immediately), so both "observations" can come from the same
//     instant. A settle + re-read guarantees the time separation the confirmation
//     is for: a transient inspect (dockerd mid-restart, the brief pre-IP window)
//     never destroys a healthy container.
//   - Paced, not capped: heal attempts walk their own durable ladder in
//     appsRuntimeState (same shape as the crash backoff, up to a 30m cap, but a
//     SEPARATE history - sharing one would let a heal's attempts hold down the
//     very container it just recreated, and would block the heal of a container
//     that happens to be crash-looping). A hard attempt cap would park the heal in
//     a terminal state until the FluxOS process restarts, which is not level-based
//     - a reconciler keeps trying at a bounded rate.
//     The app stays placed here while that runs. apprunning states which apps this
//     node holds, and a container that is broken or absent does not change that, so
//     the heal is this node's only route back to a working instance - nowhere else
//     picks the app up. Which is why the pacing is the bound and a cap is not: the
//     retries cost a paced recreate each, and stopping them strands the app on a
//     node that is still claiming it, with its bind-mounted data.
//   - Never uninstalls: unlike the vanished path, a failed heal recreate does not
//     escalate to removeAppLocally. The spec and image are fine; only the host
//     networking hit a conflict.
//
// The one fact that must survive a FluxOS restart is "I removed this container on
// purpose" (otherwise a restart between the remove and the recreate makes the next
// reconcile read the absence as tampering and, on a failed recreate, uninstall the
// app). That lives in appsRuntimeState.networkHealRemoval, not here.
const NETWORK_DETACH_CONFIRM_MS = 3000;
// ...and the detach must ALSO have persisted for this long since we first saw it.
// A dockerd restart with live-restore can answer an inspect before libnetwork has
// re-populated endpoint IPs on running containers - and the event-stream reconnect
// sweep enqueues every component at exactly that moment, so a short confirm alone
// would rebuild every container on the node. This is wall-clock since the first
// sighting, NOT a count of reconcile passes (two passes can land in the same
// instant), so it is a real settle window whatever the trigger cadence.
const DETACHED_PERSIST_MS = 60 * 1000;
// id -> ms epoch of the first detached sighting of the current episode
const detachedSince = new Map();
// One container detached is a stale endpoint. Several at once is the daemon, not
// the containers - refuse to force-remove the whole node's workload on that read.
const DETACH_STORM_THRESHOLD = 3;
// a pruned network cannot be repaired by recreating the container - re-check on a
// slow pace so a restored network is picked up without an hour's wait
const NETWORK_PRUNED_RETRY_MS = 5 * 60 * 1000;
// a container is normally verified attached only on the reconcile after its start,
// i.e. the hourly sweep. But this pathology is BORN at start time, so re-check
// shortly after every start/recreate we perform: detached-at-boot then heals in
// under a minute, with the sweep as the backstop. (Docker network events cannot
// cover this: a container born detached never emits a disconnect.)
const POST_START_VERIFY_MS = 30 * 1000;
// how long a run must last for the component to count as having run on this node
const FIRST_RUN_PROOF_MS = config.fluxapps.firstRunProofMs;

// identifiers whose detach/prune was already recorded as a tampering event, so the
// paced retries record it once per episode rather than once per attempt (the count
// feeds a node-level signal). Cleared once the container is seen attached.
const networkDetachedNoted = new Set();
const networkPrunedNoted = new Set();

// The reconciler's canonical id is the bare component identifier
// (`{component}_{app}`). Deciders disagree on the form they pass — masterSlave
// uses the bare identifier, the syncthing flow passes the flux-prefixed docker
// name — so we normalise every inbound id here, at the boundary, the same way
// dockerService normalises to the prefixed form for docker calls. This keeps the
// spec lookup and all in-memory state (controllerDesired/backoff/runtime) keyed
// consistently no matter which decider triggered the reconcile.
const canonical = (id) => dockerService.getBaseAppName(id);

// A clock that a change of the system's time does not move.
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

// --- restart policy ------------------------------------------------------
// getRestartPolicy is the ONLY place the policy source lives. Today it returns
// the constant 'always' (restores the pre-FluxOS Docker `restart: always`
// behavior). v9: return spec.comp.restartPolicy ?? 'always'.
// eslint-disable-next-line no-unused-vars
function getRestartPolicy(spec) {
  return 'always';
}

/**
 * Whether a stopped container should be (re)started under the given policy and
 * its actual last exit code. exitCode === null means the container has never
 * run (Docker state 'created'), i.e. an initial start.
 */
function policyAllowsRun(policy, exitCode) {
  switch (policy) {
    case 'on-failure': return exitCode === null || exitCode !== 0;
    case 'no': return exitCode === null;
    default: return true; // always / unless-stopped
  }
}

// --- desired/actual state ------------------------------------------------

/**
 * Resolves a component identifier to its local installed spec, or null if the
 * app is not installed on this node. Returns the component, plus g:/r: flags.
 */
async function getLocalComponentSpec(identifier) {
  const mainAppName = identifier.split('_')[1] || identifier;
  let appSpec;
  try {
    const database = dbHelper.databaseConnection().db(config.database.appslocal.database);
    appSpec = await dbHelper.findOneInDatabase(database, localAppsInformation, { name: mainAppName }, { projection: { _id: 0 } });
  } catch (err) {
    // A DB read failure is transient, not "not installed". Throw a tagged error so
    // reconcile defers + retries rather than silently dropping the recovery.
    const error = new Error(`failed to read local spec for ${identifier}: ${err.message}`);
    error.transient = true;
    throw error;
  }
  if (!appSpec) return null;
  const { readable: [decryptedSpec] } = await appQueryService
    .decryptEnterpriseApps([appSpec], { formatSpecs: false });
  if (!decryptedSpec) {
    // Decryption failed (e.g. the enterprise key isn't loaded yet at boot). Never
    // proceed on still-encrypted data: containerData would be unreadable, so we'd
    // misclassify g:/r: or start a container on garbage. Treat as transient like a
    // DB read failure so reconcile defers and retries once the key is available.
    const error = new Error(`failed to decrypt enterprise spec for ${identifier}`);
    error.transient = true;
    throw error;
  }
  appSpec = decryptedSpec;

  let comp;
  if (appSpec.version >= 4 && Array.isArray(appSpec.compose)) {
    const componentName = identifier.split('_')[0];
    comp = appSpec.compose.find((c) => c.name === componentName);
    if (!comp) return null;
  } else {
    comp = appSpec; // v1-3: the app itself is the single component
  }

  // Classify via the canonical parser (sync flags are valid only on the primary
  // mount), NOT a loose substring: `'/data|g:/db'.includes('g:')` is true but the
  // g: is in an invalid non-primary position, so it is NOT a g: component. Also flag
  // an unparseable spec so reconcile can fail loud instead of looping (the container
  // could never be created — volume construction would throw on the same spec).
  const cd = comp.containerData || '';
  const syncMode = mountParser.getComponentSyncMode(cd);
  let invalidSpec = false;
  let invalidReason = null;
  if (cd) {
    try {
      mountParser.parseContainerData(cd);
    } catch (err) {
      invalidSpec = true;
      invalidReason = err.message;
    }
  }
  return {
    appSpec, comp, isG: syncMode === 'g', isR: syncMode === 'r', isS: syncMode === 's', isSynced: syncMode !== null, invalidSpec, invalidReason,
  };
}

/**
 * Reads the container's actual state from Docker. exitCode is null when the
 * container has never run (state 'created') so restart policies treat it as an
 * initial start.
 *
 * An inspect failure is ambiguous: the container may be genuinely gone, docker
 * may be unreachable (mid dockerd-restart), or the single inspect call failed
 * transiently while docker is fine. These surface as different,
 * version-dependent errors, so rather than pattern-match the error we probe
 * the daemon with a list call and use its ANSWER, not just its success:
 *   - list throws            -> docker is down: defer (reachable false)
 *   - container IS listed    -> the inspect failure was transient; the
 *                               container exists (indeterminate run-state):
 *                               defer, the next inspect succeeds. Treating it
 *                               as vanished here would falsely record
 *                               tampering, then recreate -> 409 -> uninstall a
 *                               healthy app.
 *   - container NOT listed   -> docker itself confirms absence: vanished.
 */
async function dockerActual(identifier) {
  try {
    const info = await dockerService.dockerContainerInspect(identifier);
    const everRan = info.State && info.State.Status !== 'created';
    // docker's record of the last death - the truth even when the die event was
    // missed (reboot, FluxOS restart, stream gap). Zero value (0001-01-01) means
    // the container never finished.
    const finishedParsed = Date.parse(info.State?.FinishedAt ?? '');
    const finishedAt = Number.isFinite(finishedParsed) && finishedParsed > 0 ? finishedParsed : null;
    // when the container's last run began, on the same clock as Docker's events
    const startedParsed = Date.parse(info.State?.StartedAt ?? '');
    const startedAt = Number.isFinite(startedParsed) && startedParsed > 0 ? startedParsed : null;
    return {
      reachable: true,
      exists: true,
      // A PAUSED container reports Running: true - docker freezes the processes
      // and leaves the record saying they are up. Reading that as running is how
      // a frozen container became invisible to everything: this function said
      // "healthy, nothing to do", the sampler skipped it so its charts flatlined
      // with no explanation, and FDM went on routing traffic to something that
      // would never answer.
      //
      // It also put this function at odds with appStartupManager, which
      // enumerates boot candidates from the LISTING's State (where paused is not
      // 'running'). Boot handed the container over saying it needed starting and
      // this said it was already up - every boot, forever. The two now agree.
      running: !!(info.State && info.State.Running) && !info.State.Paused,
      paused: !!(info.State && info.State.Paused),
      // docker has begun removing it, and the removal may still be running
      // after the caller that asked for it stopped waiting
      removing: info.State?.Status === 'removing',
      exitCode: everRan ? (info.State.ExitCode ?? null) : null,
      // the kernel's verdict, not the entrypoint's: an image that swallows its
      // payload's status still cannot hide this one
      oomKilled: !!(info.State && info.State.OOMKilled),
      finishedAt,
      startedAt,
      // docker's health-check verdict ('starting', 'healthy', 'unhealthy'); null when
      // the image declares no health check
      health: info.State?.Health?.Status ?? null,
      // classified from THIS inspect so the running-branch network check needs no
      // second docker call (and no TOCTOU between two inspects).
      attachment: dockerService.classifyContainerNetworkAttachment(info),
    };
  } catch (err) {
    let containers;
    try {
      containers = await dockerService.dockerListContainers(true);
    } catch (probeErr) {
      return { reachable: false, exists: false, running: false, exitCode: null };
    }
    const dockerName = dockerService.getAppDockerNameIdentifier(identifier);
    const listed = containers.some((c) => Array.isArray(c.Names) && c.Names.includes(dockerName));
    if (listed) {
      return {
        reachable: true, exists: true, running: false, exitCode: null, indeterminate: true,
      };
    }
    return { reachable: true, exists: false, running: false, exitCode: null };
  }
}

// The operations that build or tear down an app's containers.
const CONSTRUCTING = new Set(['install', 'remove', 'redeploy', 'rebuild']);

// app -> its component identifiers whose pass waits for the operation holding the
// app to end
const awaitingRelease = new Map();

// Component identifiers whose rebuild waits for the network policy to be confirmed.
const awaitingPolicy = new Set();

/**
 * Whether the component's app is being built or torn down: an install, removal,
 * redeploy or rebuild of that app holds it, or a removal of it is pending - the
 * operation it stops releases the app to that removal, never to a start.
 * @param {string} identifier
 * @returns {boolean}
 */
function heldByConstruction(identifier) {
  const mainAppName = identifier.split('_')[1] || identifier;
  return operationRegistry.isRemoving(mainAppName) || CONSTRUCTING.has(operationRegistry.get(mainAppName)?.type);
}

/**
 * Passes the component again once the operation holding its app ends - on the
 * next turn, after the app's next operation, if any, has taken it.
 * @param {string} identifier
 */
function deferUntilReleased(identifier) {
  const mainAppName = identifier.split('_')[1] || identifier;
  if (!awaitingRelease.has(mainAppName)) awaitingRelease.set(mainAppName, new Set());
  awaitingRelease.get(mainAppName).add(identifier);
}

/**
 * Whether this node is held out of service, by any owner. A held node is giving its
 * apps up, so nothing is rebuilt or started on it. A stop is still carried out.
 * @returns {boolean}
 */
function nodeHeld() {
  return nodeDosState.getStickyDosMessage() !== null;
}

/**
 * Runs a rebuild of the component's container as an operation on its app: taken
 * now or refused, and while it runs nothing else runs on the app. Refused, the
 * component is passed again once the app is free; stopped by a removal, it ends
 * and the removal runs. Not run on a node held out of service.
 * @param {string} identifier
 * @param {function(object): Promise<void>} rebuild Given the operation.
 * @returns {Promise<void>}
 */
async function rebuildHolding(identifier, rebuild) {
  if (nodeHeld()) {
    fluxEventBus.count('reconciler:held', identifier, 'nodeHeld');
    return;
  }
  const mainAppName = identifier.split('_')[1] || identifier;
  try {
    await operationRegistry.submit(mainAppName, 'rebuild', rebuild, { owner: `appReconciler ${identifier}` });
  } catch (error) {
    if (error instanceof operationRegistry.OperationRefusedError) {
      fluxEventBus.count('reconciler:deferred', identifier, 'operationHeld');
      deferUntilReleased(identifier);
      return;
    }
    if (error instanceof operationRegistry.OperationPreemptedError) {
      log.info(`appReconciler - the rebuild of ${identifier} stopped for ${error.by}`);
      return;
    }
    throw error;
  }
}

function passAwaitingPolicy() {
  const identifiers = [...awaitingPolicy];
  awaitingPolicy.clear();
  identifiers.forEach((identifier) => enqueue(identifier)); // eslint-disable-line no-use-before-define
}

/**
 * rebuildHolding for a rebuild that creates a container. The blocked images are in the network
 * policy, so none is created before this node has confirmed it: the component is passed again
 * once it has.
 * @param {string} identifier
 * @param {function(object): Promise<void>} rebuild Given the operation.
 * @returns {Promise<void>}
 */
async function rebuildContainer(identifier, rebuild) {
  if (!globalState.policyReady) {
    if (!awaitingPolicy.size) globalState.waitForPolicyReady().then(passAwaitingPolicy);
    awaitingPolicy.add(identifier);
    fluxEventBus.count('reconciler:deferred', identifier, 'policyUnconfirmed');
    return;
  }
  await rebuildHolding(identifier, rebuild);
}

// An install, redeploy or removal takes down every component of its app, so once
// it holds the app it waits for the passes already acting on them: a restart
// still under way starts the container it is taking down. A pass that starts
// after the app is held defers to the operation (heldByConstruction). A rebuild
// is a pass's own. It stops the containers that share its component's volume
// before a new one is made, and waits for no pass on them: a volume is rebuilt
// only once it is missing, and no pass starts a component over a missing volume.
const WAITS_FOR_PASSES = new Set(['install', 'remove', 'redeploy']);

/**
 * What an operation that has taken an app waits for before it runs, while the
 * reconciler runs: the passes in flight on the app's components, for an
 * operation that takes them down.
 * @param {string} mainAppName
 * @param {string} type The operation's type.
 * @returns {Promise<void>}
 */
async function passesActingOn(mainAppName, type) {
  if (!WAITS_FOR_PASSES.has(type)) return;
  const passes = [...inFlight.entries()]
    .filter(([identifier]) => (identifier.split('_')[1] || identifier) === mainAppName)
    .map(([, pass]) => pass.catch(() => {}));
  if (!passes.length) return;
  fluxEventBus.publish('app:operationWaiting', { appName: mainAppName, operation: type, for: 'reconciler' });
  await Promise.all(passes);
}

/**
 * Passes again, on the next turn, the components that waited for the app's
 * operation to end, and every component of the app an election has decided: the
 * operation may have replaced its container, and its own stops raise no die event.
 * Told by the operation registry while the reconciler runs.
 * @param {string} mainAppName The app whose lease was released.
 */
function passReleased(mainAppName) {
  const identifiers = awaitingRelease.get(mainAppName) ?? new Set();
  awaitingRelease.delete(mainAppName);
  controllerDesired.forEach((state, identifier) => {
    if ((identifier.split('_')[1] || identifier) === mainAppName) identifiers.add(identifier);
  });
  if (!identifiers.size) return;
  // eslint-disable-next-line no-use-before-define
  setImmediate(() => identifiers.forEach((identifier) => enqueue(identifier)));
}

/**
 * Whether another subsystem currently owns this container - an install, removal or
 * redeploy of its app, or the transient window of a deliberate stop/restart/kill
 * (tracked in stoppingContainers). The reconciler must not actuate while one of
 * these is in flight. A backup, restore or owner action is not one: it holds the
 * component through operationDesired or the operator lock, and the reconciler
 * keeps acting on it.
 */
function isManagedElsewhere(identifier) {
  if (heldByConstruction(identifier)) return true;
  const mainAppName = identifier.split('_')[1] || identifier;
  if (globalState.stoppingContainers.has(dockerService.getAppIdentifier(identifier))) return true;
  // an app being removed, including one whose removal is still cleaning up
  if (globalState.departingApps.has(mainAppName)) return true;
  // an app boot has not yet confirmed this node still holds
  if (globalState.unconfirmedApps.has(mainAppName)) return true;
  return false;
}

/**
 * What this component should be doing, why, and - when the answer is an operator
 * stop - whether that operator asked for a hard kill.
 *
 * The lock and the force flag come from one read. A read that fails rejects,
 * and the pass is retried without acting: an unread lock is not a lifted one.
 *
 * @returns {Promise<{desired: boolean|null, reason: string, force: boolean}>}
 */
async function effectiveDesiredRunning(identifier, spec, actual) {
  const operatorStop = await appsRuntimeState.operatorStopState(identifier);
  if (operatorStop.stopped) {
    // A start the election has yet to decide keeps the lock, and is reported as
    // what it is waiting for.
    const reason = operatorStop.startRequested ? 'startAwaitsElection' : 'operatorStopped';
    return { desired: false, reason, force: operatorStop.force };
  }
  // Rejects when the read fails, as the lock does: an unread mark is not a cleared one.
  const held = await appsRuntimeState.dataHold(identifier);
  if (held) return { desired: false, reason: held.reason, force: false };
  if (operationDesired.get(identifier) === 'stopped') return { desired: false, reason: 'operationHold', force: false };
  if (leavingCopies.has(identifier)) return { desired: false, reason: 'leavingCopy', force: false };
  if (spec.isG || spec.isR) {
    const cd = controllerDesired.get(identifier) ?? null;
    // No controller opinion yet. controllerDesired is in-memory, so a FluxOS
    // restart wipes it while the container keeps running (Docker is independent of
    // the FluxOS process). Take no action - leave the container as-is until the
    // masterSlave/syncthing decider re-derives intent. Treating "unset" as "stop"
    // here would bounce every running syncthing app on every FluxOS restart.
    if (cd === null) return { desired: null, reason: 'awaitingController', force: false };
    if (cd !== 'running') return { desired: false, reason: 'controllerDesired', force: false };
  }
  // An s: component runs on policy. The one opinion that stops it is the monitor's, for
  // as long as its folder may not send: over a volume that is away or lost its data, or
  // one whose data is not established.
  if (spec.isS && controllerDesired.get(identifier) === 'stopped') return { desired: false, reason: 'controllerDesired', force: false };
  const desired = policyAllowsRun(getRestartPolicy(spec), actual.exitCode);
  // Nor is it started before the syncthing monitor has read its folder, or while that
  // folder receives: what its volume holds is the monitor's to decide before its app
  // writes there. One that runs is left as it is. The monitor's first pass since
  // FluxOS started, and the write that sets the folder to send, each have it looked at
  // again.
  if (spec.isS && desired && actual.exists && !actual.running) {
    if (globalState.syncthingAppsFirstRun) {
      awaitingFirstFolderRead.add(identifier);
      return { desired: null, reason: 'awaitsItsFolderToBeRead', force: false };
    }
    if (globalState.receivingFolderIds.has(dockerService.getAppIdentifier(identifier))) return { desired: null, reason: 'awaitsItsFolderToSend', force: false };
  }
  if (desired && nodeHeld()) return { desired: null, reason: 'nodeHeld', force: false };
  // A start alone waits: one that runs keeps the volume it was started on, and one
  // with no container is created. The syncthing monitor has the component looked at
  // again once the volume has caught up.
  if (desired && actual.exists && !actual.running && sharedVolumes.volumesCatchingUp(spec.appSpec, spec.comp).length) {
    return { desired: null, reason: 'awaitsSharedVolume', force: false };
  }
  // Only an operator asks for a hard kill; every other stop reason is a drain.
  return { desired, reason: desired ? 'running' : 'policy', force: false };
}

/**
 * The run state the reconciler would converge this component to right now, and
 * why — the same spec read, docker probe and policy a reconcile pass uses, so a
 * caller reporting on an operator command never re-derives the decision.
 *
 * `desired` is null for a g:/r: component whose decider has not spoken, for one that would
 * run on a node held out of service, and for a stopped one whose shared volume is still
 * catching up: the reconciler takes no action, which is neither running nor stopped.
 *
 * Throws what getLocalComponentSpec throws — a transient spec read is not an
 * answer, and reporting one as "not running" would tell an operator their app
 * is held when nothing has decided anything.
 *
 * @param {string} rawIdentifier
 * @param {object} [actual] The component's dockerActual, when the caller has just read it.
 * @returns {Promise<{desired: boolean|null, reason: string, force: boolean}>}
 */
async function desiredRunState(rawIdentifier, actual) {
  const identifier = canonical(rawIdentifier);
  const spec = await getLocalComponentSpec(identifier);
  if (!spec) return { desired: false, reason: 'notInstalled', force: false };
  if (spec.invalidSpec) return { desired: false, reason: 'invalidSpec', force: false };
  return effectiveDesiredRunning(identifier, spec, actual ?? await dockerActual(identifier));
}

/**
 * Whether an app one of whose containers could not be rebuilt is a failed install, to be
 * removed: the component is meant to run, and no component of the app has run here.
 *
 * An app that syncs data is never one. Its copy holds the owner's data before any component has
 * run - a standby's, or one still receiving - so whether the copy may go is the give-up pass's
 * question, which asks what the other holders hold.
 *
 * Rejects when a record or the installed specification cannot be read.
 * @param {string} mainAppName
 * @param {string} identifier The component not rebuilt, counted whatever the specification names.
 * @returns {Promise<boolean>}
 */
async function isFailedInstall(mainAppName, identifier) {
  const { desired } = await desiredRunState(identifier);
  if (desired !== true) return false;
  const installed = await appQueryService.installedApps(mainAppName);
  if (installed?.status !== 'success') throw new Error(`the installed specification of ${mainAppName} could not be read`);
  const { readable, unreadable } = await appQueryService.decryptEnterpriseApps(installed.data, { formatSpecs: false });
  if (unreadable.length) throw new Error(`the installed specification of ${mainAppName} could not be decrypted`);
  if (readable.some((app) => mountParser.syncedComponentIdentifiers(app).length > 0)) return false;
  const ids = new Set([identifier, ...readable.flatMap(mountParser.componentIdentifiers)]);
  const states = await Promise.all([...ids].map((id) => appsRuntimeState.getState(id)));
  return !states.some((state) => state?.hasSuccessfullyStarted === true);
}

/**
 * Recreates a vanished container (no Docker event fires for absence), recording
 * the tampering signals. When the recreate fails, the app is kept, the component
 * down and its recreate tried again (appsRuntimeState.recordRebuildFailure), unless
 * it is a failed install, which is removed as a step of the rebuild.
 * @param {string} identifier
 * @param {object} op The rebuild operation holding the app.
 * @returns {Promise<void>}
 */
async function recreateMissing(identifier, op) {
  const mainAppName = identifier.split('_')[1] || identifier;

  // `container_vanished` is the heaviest tampering signal this node emits and it
  // asserts one thing: a container that existed here went away and FluxOS did not
  // take it. FluxOS records each container once it exists
  // (appsRuntimeState.recordContainerCreated) and each it takes down before it
  // sends the removal (appsRuntimeState.setRemovedByFluxOs). An absence FluxOS
  // caused is evidence of nothing, nor is that of a component with no container
  // here yet, such as one an update added and could not install. Either way the
  // container is created below - only the accusation is withheld. The removal
  // record is cleared by the create, not by being read here: a recreate that
  // fails leaves the absence FluxOS's.
  let removedByFluxOs;
  let createdHere;
  try {
    removedByFluxOs = await appsRuntimeState.isRemovedByFluxOs(identifier);
    createdHere = (await appsRuntimeState.getState(identifier))?.containerCreated === true;
  } catch (err) {
    log.warn(`appReconciler - cannot read whether FluxOS removed the missing ${identifier} (${err.message}); deferring rather than treating it as vanished`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (removedByFluxOs) {
    log.info(`appReconciler - ${identifier} is missing because FluxOS removed it; recreating without recording a tampering event`);
  } else if (!createdHere) {
    log.info(`appReconciler - ${identifier} has had no container here; creating it without recording a tampering event`);
  } else {
    await appTamperingDetectionService.recordEvent(mainAppName, 'container_vanished', `Container ${identifier} missing, not found in Docker`);
  }
  try {
    // Created, not started: the pass this enqueues starts it against the desired
    // state as it is then, which a recreate of minutes may have changed.
    await containerHealthMonitor.recreateMissingContainers(identifier, { start: false, signal: op.signal });
    appInspector.startAppMonitoring(identifier);
    log.info(`appReconciler - recreated missing container ${identifier}`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'recreated' });
    enqueue(identifier);
    scheduleRetry(identifier, POST_START_VERIFY_MS); // verify it came up attached
  } catch (err) {
    // stopped for a removal, which runs next
    if (err instanceof operationRegistry.OperationPreemptedError) throw err;
    // Removal must be justified by the state of the world NOW, not at
    // classification time: a whole recreate attempt (image pull - up to
    // minutes) sits between them, during which a redeploy can legitimately
    // create the container (isManagedElsewhere is only sampled at reconcile
    // entry), or our own recreate can fail AFTER creating it (start/network
    // step). If the container exists, the failure is moot: no tamper events,
    // no removal - retry shortly and converge on the actual state.
    const containerExistsNow = await dockerService.getDockerContainerOnly(identifier).catch(() => undefined);
    if (containerExistsNow) {
      log.info(`appReconciler - recreate of ${identifier} failed (${err.message}) but the container now exists; skipping removal`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    // A database that did not answer says nothing about the container: the
    // recreate never got as far as building it.
    if (dbHelper.isDatabaseError(err)) {
      log.warn(`appReconciler - recreate of ${identifier} could not read what it needs (${err.message}); retrying, not removing`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    log.error(`appReconciler - failed to recreate ${identifier}: ${err.message}`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'recreateFailed', reason: err.message });
    await appTamperingDetectionService.recordEvent(mainAppName, 'recreation_failed', `Container recreation failure: ${err.message}`);
    if (appTamperingDetectionService.isNetworkMissingError(err.message)) {
      await appTamperingDetectionService.recordEvent(mainAppName, 'network_pruned', `Docker network missing during recreation: ${err.message}`);
    }
    // A recreate that fails (an image that cannot be pulled, a bad update) is no
    // reason to delete an established app and its data. A record that cannot be
    // read decides nothing.
    let failedInstall;
    try {
      failedInstall = await isFailedInstall(mainAppName, identifier);
    } catch (stateError) {
      log.warn(`appReconciler - whether ${mainAppName} is a failed install could not be read (${stateError.message}); retrying, not removing`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    if (!failedInstall) {
      const keptWait = Math.max(await appsRuntimeState.recordRebuildFailure(identifier), MANAGED_RETRY_MS);
      log.warn(`appReconciler - ${identifier} could not be recreated; ${mainAppName} is kept, retrying in ${Math.round(keptWait / 1000)}s`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'recreateFailedKept', waitMs: keptWait });
      scheduleRetry(identifier, keptWait);
      return;
    }
    log.warn(`REMOVAL REASON: Container recreation failure, never ran here - ${mainAppName} (appReconciler)`);
    await appUninstaller.removeAppLocally(mainAppName, null, false, true, true, { parent: op });
  }
}

/**
 * Recreate a container that was removed to clear a detached network endpoint.
 * Deliberately NOT recreateMissing: a failure here must not escalate to
 * uninstalling the whole app (the trigger is a transient host-networking
 * conflict, not tampering). On failure we just re-arm a retry; the next pass
 * paces it on the heal ladder. The container is created, not started: the pass
 * this enqueues starts it against the desired state. The durable heal-removal flag is NOT cleared here: only seeing the
 * container back proves the heal worked.
 * @param {string} identifier
 * @param {object} op The rebuild operation holding the app.
 * @returns {Promise<void>}
 */
async function recreateForNetworkHeal(identifier, op) {
  const mainAppName = identifier.split('_')[1] || identifier;
  try {
    // softOnly: a hard install would REFORMAT the app's data volume (createAppVolume
    // fallocates + mke2fs). We removed a live container whose data was intact, so a
    // recreate that cannot verify the volume must fail and be retried - never wipe it.
    await containerHealthMonitor.recreateMissingContainers(identifier, { softOnly: true, start: false, signal: op.signal });
    appInspector.startAppMonitoring(identifier);
    log.info(`appReconciler - recreated ${identifier} to clear a detached network endpoint`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'recreated', reason: 'networkDetached' });
    enqueue(identifier);
    scheduleRetry(identifier, POST_START_VERIFY_MS); // verify it came up attached
  } catch (err) {
    // stopped for a removal, which runs next
    if (err instanceof operationRegistry.OperationPreemptedError) throw err;
    // Same diagnostics the vanished path emits - minus the uninstall escalation.
    // Without these a heal-removed container whose recreate keeps failing (e.g. its
    // network was pruned in the meantime) would loop with no operator-visible signal.
    log.error(`appReconciler - failed to recreate ${identifier} after network detach: ${err.message}; will retry (app NOT uninstalled)`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkHealRecreateFailed', reason: err.message });
    await appTamperingDetectionService.recordEvent(mainAppName, 'recreation_failed', `Container recreation failure after network detach: ${err.message}`).catch(() => {});
    if (appTamperingDetectionService.isNetworkMissingError(err.message) && !networkPrunedNoted.has(identifier)) {
      networkPrunedNoted.add(identifier);
      await appTamperingDetectionService.recordEvent(mainAppName, 'network_pruned', `Docker network missing while recreating ${identifier}: ${err.message}`).catch(() => {});
    }
    await appsRuntimeState.recordRebuildFailure(identifier, { paced: true });
    scheduleRetry(identifier, MANAGED_RETRY_MS);
  }
}

/**
 * Drops all bookkeeping for a healthy container: the in-memory episode markers and
 * the durable heal state (the "I removed this on purpose" flag and the heal ladder).
 * Called whenever the container is seen to EXIST and not be detached - existing is
 * what makes the removal flag stale, so this must not be gated on `running`, or the
 * flag would leak on every path that leaves the container stopped (a g: component
 * awaiting its controller, an operator stop) and would then divert a later, genuine
 * disappearance away from the vanished path forever.
 */
async function clearNetworkHealState(identifier) {
  networkDetachedNoted.delete(identifier);
  networkPrunedNoted.delete(identifier);
  detachedSince.delete(identifier);
  await appsRuntimeState.clearNetworkHeal(identifier);
}

/**
 * Whether a detached container can actually be recreated after we destroy it.
 * The heal removes FIRST and recreates second, so every precondition of the
 * recreate must hold BEFORE the remove - otherwise we turn a partially-alive
 * container into a permanently gone one. Returns null when it is safe to proceed,
 * or a reason string.
 */
async function networkHealBlocker(identifier, spec) {
  // recreateMissingContainers throws unconditionally on a spec with no compose
  // array (v1-3 apps, which getLocalComponentSpec explicitly supports). Removing
  // such a container destroys it forever: the recreate can never succeed, and the
  // heal - by design - never escalates to an uninstall that would re-place the app.
  if (!(spec.appSpec.version >= 4 && Array.isArray(spec.appSpec.compose) && spec.appSpec.compose.length)) {
    return 'the app has no compose spec, so its container cannot be recreated';
  }
  // The recreate refuses to reformat (softOnly), so an unverifiable volume means it
  // would fail AFTER we destroyed the container. Check the same thing the recreate
  // checks, before committing.
  const mainAppName = identifier.split('_')[1] || identifier;
  const componentName = identifier.split('_')[0];
  const isComponent = identifier.includes('_');
  const volumeMounted = await volumeService
    .verifyAppVolumeMount(mainAppName, true, isComponent ? componentName : spec.comp.name)
    .catch(() => false);
  if (!volumeMounted) {
    return 'its data volume cannot be verified as mounted, so the recreate would fail';
  }
  return null;
}

/**
 * Heals a container that looks running-but-detached from its own docker network:
 * confirm it (settle + re-inspect), require its network to still exist, then
 * force-remove (keeping bind-mounted data) and recreate with a fresh endpoint.
 * Force-remove is required because the recreate path (appDockerCreate) 409s on an
 * existing container name; `docker network connect` on a live container does not
 * restore published host ports, so only a recreate fully heals it.
 */
async function healDetachedNetwork(identifier, mainAppName, spec) {
  // Confirm in-pass: a detached read can be transient (dockerd mid-restart, the
  // brief window before an endpoint gets its IP). Settle, then look again, and
  // only destroy on a state that survived the gap.
  log.warn(`appReconciler - ${identifier} appears detached from its docker network; confirming before acting`);
  await serviceHelper.delay(NETWORK_DETACH_CONFIRM_MS);
  const confirmed = await dockerActual(identifier);
  if (!confirmed.reachable || confirmed.indeterminate || !confirmed.exists || !confirmed.running) {
    // docker went unhappy, or the container is no longer running: nothing here can
    // be justified on this read. The next pass reconciles whatever it actually is.
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (!dockerService.isContainerDetachedFromNetwork(confirmed.attachment)) {
    log.info(`appReconciler - ${identifier} is attached after all; no heal needed`);
    await clearNetworkHealState(identifier);
    return;
  }
  const { networkMode } = confirmed.attachment;

  // The detach must also have PERSISTED. A dockerd restart (live-restore) can serve
  // a successful inspect before libnetwork has re-populated endpoint IPs, and the
  // reconnect sweep enqueues everything at that moment - without a real settle
  // window we would rebuild every container on the node.
  if (!detachedSince.has(identifier)) {
    detachedSince.set(identifier, Date.now());
    log.warn(`appReconciler - ${identifier} detached; waiting for it to persist before healing`);
    scheduleRetry(identifier, DETACHED_PERSIST_MS);
    return;
  }
  const detachedFor = Date.now() - detachedSince.get(identifier);
  if (detachedFor < DETACHED_PERSIST_MS) {
    scheduleRetry(identifier, DETACHED_PERSIST_MS - detachedFor);
    return;
  }

  // Several containers detached at once is a daemon-level fault, not N stale
  // endpoints. Force-removing the node's whole workload on that read is never the
  // right answer - say so loudly and wait for the daemon to settle instead.
  if (detachedSince.size >= DETACH_STORM_THRESHOLD) {
    log.error(`appReconciler - ${detachedSince.size} containers look detached at once; treating this as a docker-level fault and NOT recreating any of them (including ${identifier})`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkDetachStorm', count: detachedSince.size });
    scheduleRetry(identifier, NETWORK_PRUNED_RETRY_MS);
    return;
  }

  // Only a stale endpoint (network present, container not attached) is heal-able.
  // If the network itself is gone the recreate would fail on a missing NetworkMode,
  // so removing the container would only take it from partially-alive to removed-
  // and-unrecreatable. And absence must be PROVEN: a failed network read is not
  // evidence of a missing network, and acting on it destroys a container we then
  // cannot bring back.
  const networkState = await dockerService.dockerNetworkState(networkMode);
  if (networkState === 'unknown') {
    log.warn(`appReconciler - cannot determine whether ${networkMode} exists; deferring the heal of ${identifier}`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (networkState === 'absent') {
    if (!networkPrunedNoted.has(identifier)) {
      networkPrunedNoted.add(identifier);
      log.error(`appReconciler - ${identifier} detached because its network ${networkMode} is missing; not recreating (needs network restore, app NOT touched)`);
      await appTamperingDetectionService.recordEvent(mainAppName, 'network_pruned', `Network ${networkMode} missing while ${identifier} runs detached`);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkPruned' });
    }
    scheduleRetry(identifier, NETWORK_PRUNED_RETRY_MS); // keep watching for a restored network
    return;
  }
  networkPrunedNoted.delete(identifier);

  // Never destroy what we cannot rebuild: every precondition of the recreate must
  // hold BEFORE the remove, or the heal turns a half-alive container into a gone one.
  const blocker = await networkHealBlocker(identifier, spec);
  if (blocker) {
    log.error(`appReconciler - ${identifier} runs detached but must NOT be recreated: ${blocker}; leaving the container in place (app NOT touched)`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkHealBlocked', reason: blocker });
    scheduleRetry(identifier, NETWORK_PRUNED_RETRY_MS);
    return;
  }

  // Paced on its OWN durable ladder (0, 30s, 5m, 15m, 30m cap), not the crash one:
  // a container that keeps coming back detached is retried forever but at a decaying
  // rate, without holding down (or being held down by) the restart backoff.
  const wait = await appsRuntimeState.networkHealWaitMs(identifier);
  if (wait > 0) {
    log.warn(`appReconciler - ${identifier} still detached, backing off ${Math.round(wait / 1000)}s before the next heal attempt`);
    scheduleRetry(identifier, wait);
    return;
  }

  // The ONLY ownership sample was at reconcile entry, and everything above this
  // point - the settle, two inspects, the network probe, the volume check - has
  // taken seconds. A redeploy/backup/uninstall may have taken the container over in
  // the meantime, and force-removing it from under them is exactly what
  // isManagedElsewhere exists to prevent. Re-check at actuation time (the same
  // re-read-before-acting discipline the controller verdict and recreateMissing use).
  if (isManagedElsewhere(identifier)) {
    log.info(`appReconciler - ${identifier} was taken over by another operation during the heal confirmation; aborting the recreate`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  // The remove and the recreate are one rebuild, an operation on the app: a backup
  // or restore reads and replaces the volume it rebuilds the container over.
  await rebuildContainer(identifier, (op) => clearStaleEndpoint(identifier, mainAppName, op));
}

/**
 * Removes a container left with a stale network endpoint and recreates it, holding
 * its app.
 * @param {string} identifier
 * @param {string} mainAppName
 * @param {object} op The rebuild operation holding the app.
 * @returns {Promise<void>}
 */
async function clearStaleEndpoint(identifier, mainAppName, op) {
  log.warn(`appReconciler - ${identifier} running but not attached to its docker network; clearing the stale endpoint`);
  fluxEventBus.publish('reconciler:actuated', { identifier, action: 'networkDetached' });

  try {
    // Record the anomaly (once per episode) and the durable "I removed this on
    // purpose" flag BEFORE the remove: if FluxOS restarts in the window between the
    // remove and the recreate, the flag is the only thing that tells the next process
    // the absence was ours - without it, the vanished path records a false tampering
    // event and can uninstall the whole app on a failed recreate. The marker is only
    // set AFTER a successful record, so a failed write does not suppress the event.
    if (!networkDetachedNoted.has(identifier)) {
      await appTamperingDetectionService.recordEvent(mainAppName, 'network_detached', `Container ${identifier} running with no network endpoint on its own network`);
      networkDetachedNoted.add(identifier);
    }
    await appsRuntimeState.recordNetworkHealAttempt(identifier);
    await appsRuntimeState.setNetworkHealRemoval(identifier, true);
  } catch (err) {
    // These writes are what make the remove safe and paced, so a failure must abort
    // it - and must re-arm a retry, or the container stays broken until the hourly
    // sweep (every other failure path here paces its own retry).
    log.error(`appReconciler - cannot record the network heal of ${identifier} (${err.message}); not removing the container, will retry`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }

  // Stop the per-minute stats monitor before removing the container (mirrors the
  // uninstaller). Otherwise its interval runs against a gone container, leaking and
  // error-spamming. The recreate re-establishes it via startAppMonitoring.
  appInspector.stopAppMonitoring(identifier, true);
  try {
    // v=false: Flux data lives on bind mounts; the recreate reuses them via a soft
    // install (enforced: recreateForNetworkHeal passes softOnly).
    await dockerService.appDockerForceRemove(identifier, false);
  } catch (err) {
    // The container is still there (or partially removed): put monitoring back so a
    // container we did NOT manage to remove is not left unmonitored. The heal flag
    // stays set on purpose - the remove may have partially succeeded, and a stale
    // flag only keeps us on the recreate path (never the uninstall one).
    appInspector.startAppMonitoring(identifier);
    log.error(`appReconciler - failed to remove detached ${identifier}: ${err.message}; will retry`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  await recreateForNetworkHeal(identifier, op);
}

/**
 * Recreates a component's missing container, holding its app: on the network-heal
 * ladder when FluxOS removed it to clear a stale endpoint, as a vanished container
 * otherwise.
 * @param {string} identifier
 * @param {object} op The rebuild operation holding the app.
 * @returns {Promise<void>}
 */
async function rebuildMissing(identifier, op) {
  // Durable, so it survives a FluxOS restart mid-heal: if WE removed this
  // container to clear a stale endpoint, its absence is not tampering. Keep
  // recreating it - paced on the heal ladder, never escalating to the vanished
  // path's uninstall-on-failure. Only a container that vanished by other means
  // takes that path.
  let healRemoved;
  try {
    healRemoved = await appsRuntimeState.isNetworkHealRemoval(identifier);
  } catch (err) {
    // We cannot tell whether we removed this container ourselves. Guessing "no" is
    // the destructive guess: it records a false tampering event and can uninstall
    // the whole app on a failed recreate. Defer until the state is readable.
    log.warn(`appReconciler - cannot read the heal state of the missing ${identifier} (${err.message}); deferring rather than treating it as vanished`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (healRemoved) {
    const wait = await appsRuntimeState.networkHealWaitMs(identifier);
    if (wait > 0) {
      log.warn(`appReconciler - ${identifier} awaiting recreation after a network heal, backing off ${Math.round(wait / 1000)}s`);
      scheduleRetry(identifier, wait);
      return;
    }
    try {
      await appsRuntimeState.recordNetworkHealAttempt(identifier);
    } catch (err) {
      // unpaced retries would hammer the recreate; defer instead
      log.error(`appReconciler - cannot pace the heal recreate of ${identifier} (${err.message}); will retry`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    await recreateForNetworkHeal(identifier, op);
    return;
  }
  await recreateMissing(identifier, op);
}

/**
 * Defers a component another subsystem owns: until the operation holding its app
 * ends, or, for the other owners, for MANAGED_RETRY_MS.
 * @param {string} identifier
 */
function deferManaged(identifier) {
  if (heldByConstruction(identifier)) deferUntilReleased(identifier);
  // eslint-disable-next-line no-use-before-define
  else scheduleRetry(identifier, MANAGED_RETRY_MS);
}

/**
 * Which copy of a replicated component's folder this node holds, by the record the
 * syncthing monitor keeps of the folders that send.
 * @param {string} identifier
 * @returns {'sending'|'received'|'unknown'} `unknown` until the monitor has passed once.
 */
function sendingCopy(identifier) {
  const sending = globalState.promotedFolderIds;
  if (!sending) return 'unknown';
  return sending.has(dockerService.getAppIdentifier(identifier)) ? 'sending' : 'received';
}

/**
 * Repairs the volume of a component that did not mount, or gives its app up
 * (unusableVolume). A repair is an operation on the app, as it writes to the volume a
 * backup or restore reads and replaces, and a removal of the app stops it. One that does not
 * finish is made again after repairWaitMs, and the app is given up when no try is left. A node held out of service is giving its apps up.
 * @param {string} identifier
 * @param {string} mainAppName
 * @param {object} spec As getLocalComponentSpec gives it.
 * @param {string} reason Why the volume did not mount.
 * @returns {Promise<boolean>} Whether the component is settled: false leaves the mount to be
 *   tried again.
 */
async function settleUnusableVolume(identifier, mainAppName, spec, reason) {
  if (nodeHeld()) return false;
  const decision = await unusableVolume.decide({
    identifier, appName: mainAppName, synced: spec.isSynced, reason,
  });
  if (decision === unusableVolume.VolumeDecision.GIVE_UP) {
    unusableVolume.giveUp(identifier, mainAppName, reason);
    return true;
  }
  if (decision !== unusableVolume.VolumeDecision.REPAIR) return false;
  const unfinished = unfinishedRepairs.get(identifier);
  // A synced volume is repaired only when every other holder says it holds none of the data.
  const triesSpent = (count) => repairWaitMs(count, spec.isSynced) === null;
  const giveUpUnfinished = (count) => unusableVolume.giveUp(identifier, mainAppName, `its repair did not finish in ${count} tries`);
  // Its app is on its way out: a pass that comes before it has gone asks for that again, and repairs nothing.
  if (unfinished && triesSpent(unfinished.count)) {
    giveUpUnfinished(unfinished.count);
    return true;
  }
  const waitMs = unfinished ? unfinished.retryAt - monotonicMs() : 0;
  if (waitMs > 0) {
    scheduleRetry(identifier, waitMs); // eslint-disable-line no-use-before-define
    return true;
  }
  let outcome = null;
  await rebuildHolding(identifier, async (op) => { outcome = await volumeService.repairVolume(identifier, op.signal); });
  if (outcome === volumeService.FilesystemCheck.FAILED) {
    const count = (unfinished?.count ?? 0) + 1;
    if (triesSpent(count)) {
      unfinishedRepairs.set(identifier, { count, retryAt: 0 });
      giveUpUnfinished(count);
      return true;
    }
    const nextMs = repairWaitMs(count, spec.isSynced);
    log.warn(`appReconciler - try ${count} at repairing the volume of ${identifier} did not finish; next in ${Math.round(nextMs / 1000)}s`);
    unfinishedRepairs.set(identifier, { count, retryAt: monotonicMs() + nextMs });
    fluxEventBus.publish('volume:repairUnfinished', { identifier, count, retryMs: nextMs });
    scheduleRetry(identifier, nextMs); // eslint-disable-line no-use-before-define
    return true;
  }
  if (outcome === volumeService.FilesystemCheck.REPAIRED) {
    enqueue(identifier); // eslint-disable-line no-use-before-define
    return true;
  }
  if (outcome === volumeService.FilesystemCheck.DAMAGED) {
    unusableVolume.giveUp(identifier, mainAppName, 'its filesystem could not be repaired');
    return true;
  }
  return false;
}

// --- the reconcile -------------------------------------------------------

async function reconcile(rawIdentifier) {
  const identifier = canonical(rawIdentifier);
  // Every component is passed again once Docker is checked (containerEventsConsumer).
  if (!globalState.dockerChecked.ready) {
    fluxEventBus.count('reconciler:deferred', identifier, 'dockerUnchecked');
    return;
  }
  if (isManagedElsewhere(identifier)) {
    fluxEventBus.count('reconciler:deferred', identifier, 'managedElsewhere');
    deferManaged(identifier);
    return;
  }

  let spec;
  try {
    spec = await getLocalComponentSpec(identifier);
  } catch (err) {
    // transient failure reading the local spec (e.g. a momentary DB blip): defer and
    // retry rather than dropping the component's recovery as if it were uninstalled.
    log.warn(`appReconciler - ${identifier} spec read failed, deferring: ${err.message}`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (!spec) { // not installed here - nothing to enforce
    // drop the in-memory heal markers for a gone app (its durable runtime-state doc
    // is dropped by the uninstaller via appsRuntimeState.remove)
    networkDetachedNoted.delete(identifier);
    networkPrunedNoted.delete(identifier);
    detachedSince.delete(identifier);
    return;
  }

  // Invalid containerData (e.g. a sync flag on a non-primary mount, or an index-ref
  // primary): the spec can never be actuated — volume construction would throw — so
  // fail loud and stop. Do NOT scheduleRetry (retrying cannot fix an invalid spec)
  // and do NOT attempt a start. The hourly sweep re-surfaces it, so it stays visible
  // rather than silently looping "not ready".
  if (spec.invalidSpec) {
    log.error(`appReconciler - ${identifier} has invalid containerData, not reconciling: ${spec.invalidReason}`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'invalidSpec', reason: spec.invalidReason });
    return;
  }

  const mainAppName = identifier.split('_')[1] || identifier;

  // The component's data volume is level-based desired state owned HERE, not by
  // a @reboot crontab (unreconciled - its silent loss left volumes unmounted
  // after reboot). It must be mounted before ANY actuation touches the app dir:
  // mount-path creation or a container start against the bare
  // mountpoint writes to the host filesystem instead of the volume. It matters
  // even while the container stays stopped - a g:/r: component's syncthing
  // folder lives on it. An app whose volume cannot be mounted stays inert.
  const volumeMount = await volumeService.ensureAppVolumeMounted(identifier);
  // A volume FluxOS owes the component is made by the recreate, which installs a
  // component with no volume on a new one.
  if (volumeMount.reason === 'volume_owed') {
    const owedActual = await dockerActual(identifier);
    if (owedActual.reachable && !owedActual.exists) {
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'volumeOwed' });
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RECONCILER_BEFORE_RECREATE, identifier);
      await rebuildContainer(identifier, (op) => rebuildMissing(identifier, op));
      return;
    }
  }
  if (!volumeMount.mounted) {
    // A stop takes nothing from the app dir, and deferring it would leave the
    // container running over a missing volume with the mount-safety hold
    // unenforceable - the incident's app kept running through the gutted
    // window exactly this way. Honor a pending stop; defer everything else.
    //
    // Paused counts: dockerActual reports a paused container as not running,
    // and this branch returns before the paused normalisation below is ever
    // reached - skipping the stop here would leave a frozen container over the
    // missing volume with nothing left to release it. docker stop works on a
    // paused container.
    // The operator's stop counts here for the same reason the controller's does,
    // and is the more urgent of the two: a volume that will not mount is the state
    // support reaches for a stop IN, so a stop that waits for the mount to come
    // back is a stop that never arrives when it is wanted. It outranks the
    // controller everywhere else in this pass (see effectiveDesiredRunning) and
    // reading only the controller here was the one place it did not.
    const operatorStop = await appsRuntimeState.operatorStopState(identifier);
    const leaving = leavingCopies.has(identifier);
    if (operatorStop.stopped || leaving || controllerDesired.get(identifier) === 'stopped') {
      try {
        const actualNow = await dockerActual(identifier);
        if (actualNow.reachable && !actualNow.indeterminate && (actualNow.running || actualNow.paused)) {
          // Only an operator asks for a hard kill; every other stop reason is a
          // drain. Carried through here too, or an appkill against an unmounted
          // volume quietly becomes a graceful stop.
          const forceKill = operatorStop.stopped && operatorStop.force === true;
          let reason = 'controllerDesired';
          if (operatorStop.stopped) reason = 'operatorStopped';
          else if (leaving) reason = 'leavingCopy';
          log.info(`appReconciler - ${identifier} data volume unavailable but a stop is desired; ${forceKill ? 'killing' : 'stopping'} the container`);
          if (forceKill) {
            await dockerService.appDockerKill(identifier);
          } else {
            await dockerService.appDockerStop(identifier);
          }
          appInspector.stopAppMonitoring(identifier, false);
          fluxEventBus.publish('reconciler:actuated', {
            identifier, action: 'stopped', reason, forced: forceKill,
          });
        }
      } catch (err) {
        log.error(`appReconciler - ${identifier} stop under unavailable volume failed: ${err.message}`);
      }
    }
    log.error(`appReconciler - ${identifier} data volume not mounted (${volumeMount.reason}); deferring all actuation`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'volumeUnavailable', reason: volumeMount.reason });
    // A mount fault is recorded under the same name the boot sweep uses, so a
    // fleet query for an event sees a node whether the fault was there at boot
    // or arose mid-run. Once per distinct reason per component, not every retry.
    const faultKey = String(volumeMount.reason).split(':')[0];
    const faultEvent = appTamperingDetectionService.classifyVolumeFault(volumeMount.reason);
    if (faultEvent && volumeFaultNoted.get(identifier) !== faultKey) {
      volumeFaultNoted.set(identifier, faultKey);
      await appTamperingDetectionService.recordEvent(
        mainAppName,
        faultEvent,
        `Volume for ${identifier} not mountable: ${volumeMount.reason}`,
      );
    }
    if (await settleUnusableVolume(identifier, mainAppName, spec, volumeMount.reason)) return;
    scheduleRetry(identifier, VOLUME_MOUNT_RETRY_MS);
    return;
  }

  // Whichever copy this node holds: syncthing has to be able to put a file mount at
  // the top of a volume that only receives.
  await volumeService.restTopLevelAsSpecified(spec.appSpec, spec.comp, identifier)
    .catch((error) => log.warn(`appReconciler - ${identifier} top folder not kept as specified: ${error.message}`));
  // Whether or not the container runs: a file mount's two names are one file
  // before anything reads either. A mount that is not a plain file is refused
  // again where a start looks at it. A replicated volume is settled only on the
  // node whose folder sends: what a node adds to a folder it only receives is a
  // change the cluster does not have, which the node then reverts. A folder
  // turns sending before its component is started, so a start finds it settled.
  const replicated = Boolean(mountParser.getComponentSyncMode(spec.comp.containerData));
  const copy = replicated ? sendingCopy(identifier) : 'ownOnly';
  fluxEventBus.count('reconciler:fileMounts', identifier, copy);
  if (copy !== 'received' && copy !== 'unknown') {
    await volumeService.settleFileMounts(spec.appSpec, spec.comp, identifier)
      .catch((error) => log.warn(`appReconciler - ${identifier} file mounts not settled: ${error.message}`));
  }
  // What nothing names at the top of the volume goes into its backup folder, once
  // syncthing does not replicate it.
  await volumeService.moveUnclaimedEntries(spec.appSpec, spec.comp, identifier)
    .catch((error) => log.warn(`appReconciler - ${identifier} unclaimed entries not moved: ${error.message}`));
  volumeFaultNoted.delete(identifier);
  unfinishedRepairs.delete(identifier);
  unusableVolume.mounted(identifier);
  if (volumeMount.imageMoved) {
    await appTamperingDetectionService.recordEvent(mainAppName, 'volume_image_moved', `Volume image for ${identifier} was found somewhere other than where this node recorded it`);
  }
  if (!volumeMount.alreadyMounted) {
    log.info(`appReconciler - mounted data volume for ${identifier}`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'volumeMounted' });
  }

  const actual = await dockerActual(identifier);

  // docker unreachable (e.g. dockerd restarting): defer rather than misread the
  // container as vanished and recreate/uninstall it. A reconnect sweep and this
  // retry both re-reconcile once docker is back.
  if (!actual.reachable) {
    log.warn(`appReconciler - docker unreachable for ${identifier}, deferring reconcile`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }

  // inspect failed but docker's own list shows the container exists: transient
  // inspect failure - defer, the next inspect succeeds (its run-state is
  // unknown right now, so neither start nor stop can be justified)
  if (actual.indeterminate) {
    log.warn(`appReconciler - ${identifier} inspect failed but the container exists, deferring reconcile`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }

  // NORMALISE A PAUSED CONTAINER BEFORE DECIDING ANYTHING ELSE.
  //
  // Paused is a state nothing downstream can act on. It is not startable -
  // docker refuses with "cannot start a paused container, try unpause instead" -
  // and appDockerUnpause was retired with the rest of pause, so no primitive
  // remains that releases one directly. Left alone it is invisible and permanent.
  //
  // Stopping it converts an unrecognised state into a known one: docker stop
  // works on a paused container and leaves it exited. From there this function
  // needs no special case at all - the branches below start it on the normal path
  // (with the backoff pacing, the mount-path recreation, the controller re-read
  // and the CFS burst reapplication that appDockerStart owns), or leave it
  // stopped if that is what is wanted. Handled ahead of the desired-state branch
  // deliberately, so it is correct in both directions rather than only when the
  // component is meant to be running.
  //
  // Nothing can create a paused container from here on - pause is retired - so
  // this exists for the ones that already are, and for those a node that has not
  // upgraded yet can still make during the rollout. A daemon or host restart
  // clears them too (they come back exited), but a FluxOS restart does not, and
  // that is the one an upgrade performs.
  if (actual.paused) {
    log.warn(`appReconciler - ${identifier} is paused, which nothing can act on; stopping it so it can be reconciled normally`);
    try {
      await dockerService.appDockerStop(identifier);
      appInspector.stopAppMonitoring(identifier, false);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'unpaused' });
    } catch (err) {
      log.error(`appReconciler - failed to stop the paused ${identifier}: ${err.message}; retrying. No FluxOS primitive releases a paused container - manual remedy on the node: docker unpause ${dockerService.getAppIdentifier(identifier)}`);
      scheduleRetry(identifier, MANAGED_RETRY_MS);
      return;
    }
    // The container is exited now, so what was sampled at entry is stale in the
    // one field the branches below read. Re-enqueue rather than reason from it.
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }

  // The heal state says "this container is absent because I removed it". The moment
  // the container exists and is not detached, that is stale - whatever its run state,
  // and whatever the desired state below turns out to be. Clearing here (rather than
  // only on the running+attached path) is what stops the flag leaking on every branch
  // that leaves a container stopped (awaiting-controller g:, operator stop), which
  // would otherwise divert a later, genuine disappearance away from the vanished path.
  // Docker is removing it: whatever is left when it finishes is the next pass's.
  // Until then it is neither present nor gone, and the records of a removal stand.
  if (actual.removing) {
    log.info(`appReconciler - docker is removing ${identifier}; reconciling it once that finishes`);
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  if (actual.exists && !dockerService.isContainerDetachedFromNetwork(actual.attachment)) {
    await clearNetworkHealState(identifier);
  }
  // The container exists: its absence from now on is one to account for.
  if (actual.exists) await appsRuntimeState.recordContainerCreated(identifier);

  // An installed component has a container whether or not it is meant to run, so
  // a missing one is rebuilt, created and not started, before any run decision.
  if (!actual.exists) {
    // The recreate is an operation on the app, taken only while nothing else holds
    // it - a backup or restore included: a recreate that cannot find the volume
    // mounted rebuilds it, under the archive being read or the data being replaced.
    // The checkpoint stands before the app is taken.
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RECONCILER_BEFORE_RECREATE, identifier);
    await rebuildContainer(identifier, (op) => rebuildMissing(identifier, op));
    return;
  }

  // what this pass decides from: a start is carried out only while no opinion has
  // been written since (writeIfUnchanged's rule)
  const opinionWrites = controllerDesired.writes(identifier);
  const { desired, reason, force } = await effectiveDesiredRunning(identifier, spec, actual);

  // null = no controller opinion yet for a g:/r: component, a node held out of service, or
  // a volume it mounts still catching up: neither start nor stop, leave the container in its
  // current state until the decider speaks or the hold is lifted.
  if (desired === null) {
    fluxEventBus.count('reconciler:held', identifier, reason);
    return;
  }

  if (!desired) {
    if (actual.running) {
      // A hard kill skips the graceful shutdown window, and only an operator asks
      // for one - every other stop reason is a drain. The flag arrives with the
      // decision that read it, from the same document and the same read as the
      // lock itself, so there is no second read here to disagree with the first.
      const forceKill = force === true;
      log.info(`appReconciler - ${identifier} desired stopped, ${forceKill ? 'killing' : 'stopping'}`);
      if (forceKill) {
        await dockerService.appDockerKill(identifier);
      } else {
        await dockerService.appDockerStop(identifier);
      }
      // Monitoring follows the container. The per-minute sampler otherwise runs
      // against a stopped container, logging an error a minute until something
      // else happens to stop it.
      appInspector.stopAppMonitoring(identifier, false);
      fluxEventBus.publish('reconciler:actuated', {
        identifier, action: 'stopped', reason, forced: forceKill,
      });
    } else {
      // a pass that found the component where it is meant to be, and why: the
      // only record of a decision to leave a stopped component stopped
      fluxEventBus.count('reconciler:held', identifier, reason);
    }
    return;
  }

  if (actual.running) {
    // A running container is normally "already where we want it" - but a start
    // can succeed while leaving the container attached to NO network when
    // libnetwork holds a stale endpoint from an earlier failed "programming
    // external connectivity" (e.g. a host-port bind conflict on a restart after
    // an unclean reboot). It then runs with no IP, no embedded DNS (cannot
    // resolve sibling components by name) and no published ports, and no future
    // `docker start` repairs it - only a recreate clears the stale endpoint.
    // Verify the attachment (from the inspect dockerActual already did) before
    // trusting "running"; heal by recreating, confirmed in-pass and paced.
    if (!dockerService.isContainerDetachedFromNetwork(actual.attachment)) {
      // An operator restart is a level, not an action: it raises a generation and
      // this bounces the container once the generation passes the one already
      // actuated. Not paced by the backoff ladder - a deliberate bounce is not
      // crash recovery, and pacing it is what made six restarts look like an app
      // that could not stay up.
      const restartState = await appsRuntimeState.getState(identifier);
      const desiredGeneration = (restartState && restartState.restartGeneration) || 0;
      const actuatedGeneration = (restartState && restartState.actuatedRestartGeneration) || 0;
      if (desiredGeneration > actuatedGeneration) {
        log.info(`appReconciler - ${identifier} restart requested (generation ${desiredGeneration}); restarting`);
        await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RECONCILER_BEFORE_RESTART, identifier);
        try {
          await dockerService.appDockerRestart(identifier);
        } catch (err) {
          log.error(`appReconciler - failed to restart ${identifier} on request: ${err.message}; retrying`);
          fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restartRequestFailed', reason: err.message });
          scheduleRetry(identifier, MANAGED_RETRY_MS);
          return;
        }
        fluxEventBus.publish('reconciler:actuated', { identifier, action: 'restarted', reason: 'operatorRequested' });
        // A restart is a start, so it can come up on a stale endpoint the same way.
        scheduleRetry(identifier, POST_START_VERIFY_MS);
        // Last, because it throws. The bounce above already happened, so a write
        // failure must not also cost the event and the attachment check a
        // successful restart is owed - it is the record that failed, not the
        // restart.
        //
        // The throw reaches the pass-level retry, which PACES it - a rate, not a
        // bound, and the difference matters. UNHANDLED_FAILURE_RETRIES clears only
        // on a pass that succeeds, so a database that reads but cannot write never
        // records the generation: four bounces over fifteen seconds, then one per
        // hourly sweep for as long as the condition holds. Bounding it needs that
        // condition to be something the node observes centrally rather than each
        // write site discovering it alone, which is its own change.
        await appsRuntimeState.recordRestartGeneration(identifier, desiredGeneration);
        return;
      }
      // The container is where it should be; monitoring may not be. A stop turns
      // it off, and a stop docker never carried out leaves a running container
      // unmonitored with no later pass to notice.
      appInspector.ensureAppMonitoring(identifier);
      // A component has run here once a run of it lasts the proof window. Until
      // this one has, it is looked at again when it will have.
      if (!(restartState && restartState.hasSuccessfullyStarted)) {
        const ranMs = actual.startedAt ? Date.now() - actual.startedAt : 0;
        if (ranMs >= FIRST_RUN_PROOF_MS) {
          await appsRuntimeState.setSuccessfullyStarted(identifier);
          fluxEventBus.publish('reconciler:actuated', { identifier, action: 'firstRunProven' });
        } else {
          scheduleRetry(identifier, FIRST_RUN_PROOF_MS - ranMs);
        }
      }
      return; // running and properly attached (heal state was cleared above)
    }
    await healDetachedNetwork(identifier, mainAppName, spec);
    return;
  }

  // exists but stopped, should run -> restart, paced by the ladder only when the
  // stop carries evidence of a fault (no sleeping; the worker re-enqueues when
  // the backoff window elapses). A clean exit goes back immediately: it is an
  // operator restarting their own app far more often than it is a crash, and
  // pacing that turns a deliberate restart into what looks like an outage.
  // exitCode null is a container that has never run - an initial start, not a death.
  // A run that ended because something asked Docker to stop it did not die, whatever
  // its exit code (a stop that outlasts its timeout ends in SIGKILL, 137). The start
  // after it is a deliberate start and, as an owner's start does, begins with a clear
  // ladder. An OOM kill is a death whoever asked for a stop.
  // Docker's record of the run that ended proves the component ran here when it
  // lasted the proof window, whether or not a pass saw it running.
  if (actual.startedAt && actual.finishedAt && actual.finishedAt - actual.startedAt >= FIRST_RUN_PROOF_MS) {
    const ranState = await appsRuntimeState.getState(identifier).catch(() => undefined);
    if (ranState !== undefined && !(ranState && ranState.hasSuccessfullyStarted)) {
      await appsRuntimeState.setSuccessfullyStarted(identifier);
      fluxEventBus.publish('reconciler:actuated', { identifier, action: 'firstRunProven' });
    }
  }
  const stopRequested = !actual.oomKilled && await appsRuntimeState.stopRequestedSince(identifier, actual.startedAt);
  if (stopRequested) await appsRuntimeState.clearRestartLadder(identifier);
  const crashed = !stopRequested && (!!actual.oomKilled || (actual.exitCode !== null && actual.exitCode !== 0));
  const wait = await appsRuntimeState.restartWaitMs(identifier, actual.finishedAt);
  if (wait > 0) {
    // name which of the two put it here: a reported fault, or restarts arriving
    // fast enough to be one whatever the exit code said. Support cannot tell
    // these apart from the outside, and the difference decides what they do next.
    const cause = crashed
      ? `exit ${actual.exitCode}${actual.oomKilled ? ' (OOM-killed)' : ''}`
      : 'restarting too fast to be healthy';
    // How far up the ladder this is. waitMs alone cannot say: it is what REMAINS
    // of the rung, and the worker re-enqueues during a wait, so one rung reports
    // several times, each smaller than the last. Two backoffs cannot be compared
    // without it - which is how far a component has escalated, and whether it
    // ever went backwards. Read on the backoff path only, which is a paced
    // restart and therefore cold.
    // For the report only: a failed read leaves the rung unknown, never the wait.
    const backoffState = await appsRuntimeState.getState(identifier).catch(() => undefined);
    const rung = backoffState === undefined ? null : ((backoffState && backoffState.restartHistory) || []).length;
    log.warn(`appReconciler - ${identifier} stopped, ${cause}; backing off ${Math.round(wait / 1000)}s before restart (rung ${rung})`);
    fluxEventBus.publish('reconciler:actuated', {
      identifier, action: 'backoff', waitMs: wait, rung, crashed,
    });
    scheduleRetry(identifier, wait);
    return;
  }

  // Recreate any bind-mount paths removed while the container was stopped (e.g.
  // Syncthing cleanup of a g:/r: data folder) before starting — otherwise the
  // start fails on a missing mount source and the app backoff-loops forever.
  const isComponent = spec.appSpec.version >= 4 && Array.isArray(spec.appSpec.compose);
  await volumeService.ensureMountPathsExist(spec.comp, mainAppName, isComponent, isComponent ? spec.appSpec : null, { starting: true });

  // The restart this start satisfies is the one requested before it: read now, so
  // a failed read defers before anything is started, and a restart requested
  // while the start runs is still owed afterwards.
  const startingState = await appsRuntimeState.getState(identifier);
  const pendingGeneration = (startingState && startingState.restartGeneration) || 0;
  const satisfiesRestart = pendingGeneration > ((startingState && startingState.actuatedRestartGeneration) || 0);

  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RECONCILER_BEFORE_START, identifier);
  // A decider writes its opinion outside this single-flight, so one may have been
  // written during the awaits above; starting on what this pass read would undo it
  // (a folder a decider has just stopped). The writer's own enqueue
  // drives the next pass, so not starting here needs no retry. Nothing awaits
  // between this check and the start.
  if ((spec.isG || spec.isR || spec.isS) && controllerDesired.writes(identifier) !== opinionWrites) {
    log.info(`appReconciler - ${identifier}: a controller opinion was written during this pass, not starting it`);
    return;
  }
  // Nor if another subsystem took the app over during them: a removal begun since
  // this pass checked owns it now.
  if (isManagedElsewhere(identifier)) {
    log.info(`appReconciler - ${identifier}: taken over during this pass, not starting it`);
    return;
  }
  // The attempt is recorded once it is made, whatever it came to: a pass that
  // does not start the component walks no ladder.
  let startError = null;
  try {
    await dockerService.appDockerStart(identifier);
  } catch (err) {
    startError = err;
  }
  await appsRuntimeState.recordRestart(identifier, crashed);
  if (startError) {
    // No die event fires for a failed start (the container never ran), so a
    // dropped throw here leaves the component down until the hourly sweep.
    // Schedule our own retry. A start that never ran carries no exit code, so it
    // is not a fault and does not walk the ladder directly - it reaches the
    // ladder by filling the burst window, which these retries do comfortably
    // (restartBurstCount x MANAGED_RETRY_MS against restartBurstWindowMs). That
    // relationship is what bounds a permanently failing start, and the config
    // comment on the window is where it is stated.
    log.error(`appReconciler - failed to start ${identifier}: ${startError.message}; retrying`);
    fluxEventBus.publish('reconciler:actuated', { identifier, action: 'startFailed', reason: startError.message });
    scheduleRetry(identifier, MANAGED_RETRY_MS);
    return;
  }
  appInspector.startAppMonitoring(identifier);
  // A restart of a container that was already stopped IS this start, so the
  // request is satisfied here. Left pending, the pass that next finds it running
  // would bounce a container the operator has just watched come up.
  log.info(`appReconciler - ${identifier} restarted`);
  fluxEventBus.publish('reconciler:actuated', { identifier, action: 'started', exitCode: actual.exitCode });
  // A start is exactly when a container can come up attached to no network (a stale
  // endpoint left by an earlier failed start). The attachment we hold was sampled
  // BEFORE this start, so verify the new one shortly - otherwise a detached-at-boot
  // container waits for the hourly sweep.
  scheduleRetry(identifier, POST_START_VERIFY_MS);
  // Last, because it throws - the start above already happened, and the record
  // failing must not cost the bookkeeping that start is owed.
  if (satisfiesRestart) {
    await appsRuntimeState.recordRestartGeneration(identifier, pendingGeneration);
  }
}

// --- workqueue (per-key single-flight, boot-gated) -----------------------

function scheduleRetry(identifier, delayMs) {
  if (stopped) return;
  if (backoffTimers.has(identifier)) clearTimeout(backoffTimers.get(identifier));
  const timer = setTimeout(() => {
    backoffTimers.delete(identifier);
    enqueue(identifier);
  }, delayMs);
  if (timer.unref) timer.unref();
  backoffTimers.set(identifier, timer);
}

function runReconcile(identifier) {
  const pass = reconcile(identifier)
    .then(() => {
      // A pass that got through is the only evidence the fault has cleared.
      unhandledFailures.delete(identifier);
    })
    .catch((err) => {
      const attempt = (unhandledFailures.get(identifier) || 0) + 1;
      unhandledFailures.set(identifier, attempt);
      const retrying = attempt <= UNHANDLED_FAILURE_RETRIES;
      log.error(
        `appReconciler - reconcile ${identifier} failed: ${err.message}`
        + (retrying
          ? `; retrying (${attempt}/${UNHANDLED_FAILURE_RETRIES})`
          : `; ${attempt} consecutive failures, leaving it to the hourly sweep`),
      );
      // Published for every unhandled failure rather than at each throw site: the
      // sites that can throw are the ones nobody thought to guard, so an event
      // added per site would miss exactly the same ones the retry did.
      fluxEventBus.publish('reconciler:actuated', {
        identifier, action: 'reconcileFailed', reason: err.message, attempt, retrying,
      });
      if (retrying) scheduleRetry(identifier, MANAGED_RETRY_MS);
    })
    .finally(() => {
      inFlight.delete(identifier);
      if (dirty.has(identifier)) {
        dirty.delete(identifier);
        setImmediate(() => enqueue(identifier));
      }
    });
  // Registered synchronously: promise callbacks are microtasks, so the finally
  // above cannot run before this line and clear an entry that is not there yet.
  inFlight.set(identifier, pass);
  return pass;
}

/**
 * Schedule a reconcile of one component. Coalesces: if a reconcile for the
 * same identifier is in flight, it re-runs once when that finishes. Held until
 * the boot gate opens so nothing actuates before daemon/DB are ready, and from a
 * confirmed loss of the local database until the app database is current. Does
 * nothing once the reconciler is stopped.
 */
function enqueue(rawIdentifier) {
  if (stopped) return null;
  const identifier = canonical(rawIdentifier);
  if (!globalState.bootContainerStateSettled || heldForDatabase) {
    bootPending.add(identifier);
    return null;
  }
  if (inFlight.has(identifier)) {
    dirty.add(identifier);
    // The pass already running was started against state older than whatever
    // just changed, so it is NOT the pass a caller wanting actuation should
    // wait on. The re-run this marks dirty is, and it has no promise yet.
    return null;
  }
  return runReconcile(identifier);
}

/**
 * Change what a component is supposed to be doing, without racing a pass that is
 * deciding what to do about it.
 *
 * A reconcile reads the desired state, then acts on that answer some
 * milliseconds later once docker has answered. An intent written in that gap is
 * not seen: the pass starts a container an operator has just stopped, and the
 * next pass stops it again. The lock is written correctly and early - the
 * problem is that the check and the action are not atomic against a concurrent
 * writer, so narrowing the gap with a second check before acting would leave the
 * same defect with a smaller window.
 *
 * Instead the write takes the same per-key slot a pass takes. It waits out a
 * pass already deciding, holds the key while it writes so `enqueue` marks the
 * key dirty rather than starting one, and enqueues on release so the next pass
 * reads the intent it just wrote. The two can no longer interleave because they
 * are mutually exclusive by construction.
 *
 * The wait is one pass of ONE component - a docker probe and at most one action -
 * so an operator's command is never behind unrelated work. That is a BOUND only
 * while passes terminate, and the docker calls a pass makes carry no timeout of
 * their own: a daemon that HANGS rather than fails leaves the pass unfinished and
 * this wait with nothing to wake it.
 *
 * What that costs is durability, not correctness: nothing wrong is recorded, and
 * the caller's request hangs on a wedged daemon regardless. What is lost is a
 * FluxOS restart during the hang - the write has not landed, so the intent does
 * not survive one.
 *
 * Bounding THIS wait is not the repair - giving up on it and writing anyway
 * restores the interleave described above, which is the defect this exists to
 * fix. Bounding the docker calls is, and that is fleet-wide work rather than
 * something this function can do alone.
 * @param {string} rawIdentifier Component identifier.
 * @param {Function} mutate Writes the new intent. Awaited while the key is held.
 * @param {object} [opts]
 * @param {boolean} [opts.awaitPass] Wait for the reconcile that follows, so a
 *   caller can report what was DONE rather than what was asked for. The pass is
 *   awaited to completion, actuated or deferred - it never throws here, since
 *   runReconcile absorbs its own failures.
 * @returns {Promise<boolean>} True when a pass ran to completion. False when the
 *   intent is durable but nothing has acted on it yet - the boot gate is shut,
 *   or another pass is mid-flight and the re-run has not started. Callers that
 *   report to a user must not present false as success.
 */
async function applyIntent(rawIdentifier, mutate, { awaitPass = false } = {}) {
  const identifier = canonical(rawIdentifier);

  // A loop, not a single await: releasing the key lets a queued pass start
  // before this continues, and that pass would be reading the state we are
  // about to replace.
  // eslint-disable-next-line no-await-in-loop
  while (inFlight.has(identifier)) await inFlight.get(identifier).catch(() => {});

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  inFlight.set(identifier, held);
  try {
    await mutate();
  } finally {
    inFlight.delete(identifier);
    release();
  }

  const pass = enqueue(identifier);
  if (!awaitPass) return Boolean(pass);
  if (!pass) return false;
  await pass;
  return true;
}

/**
 * The component identifiers of a set of installed apps.
 *
 * Enterprise specs are stored encrypted (compose: []) and the component names
 * live INSIDE the blob, so the set is decrypted first - leniently: one app
 * failing to decrypt must not cost the rest their components. An app that stays
 * encrypted is enumerated from the containers docker is already holding for it,
 * matched on the `_<appname>` suffix, so it is never silently skipped. That
 * source can only see components that EXIST, which is the most that can be known
 * about such an app anyway: a vanished component of one cannot be recreated
 * either, because recreating it needs the spec.
 *
 * The listing is taken once for the whole set, and only if something failed to
 * decrypt.
 *
 * @param {Array<object>} installed Records from appQueryService.installedApps().
 * @returns {Promise<string[]>} Bare component identifiers (`<component>_<app>`,
 *   or `<app>` for v1-3) across every app given - one spelling whichever source
 *   they came from.
 */
async function componentIdsOf(installed) {
  const { readable, unreadable } = await appQueryService.decryptEnterpriseApps(installed, { formatSpecs: false });
  const ids = [];

  readable.forEach((app) => {
    if (app.version >= 4 && Array.isArray(app.compose)) {
      app.compose.forEach((c) => ids.push(`${c.name}_${app.name}`));
    } else {
      ids.push(app.name);
    }
  });

  if (!unreadable.length) return ids;

  let dockerNames;
  try {
    const containers = await dockerService.dockerListContainers(true);
    dockerNames = containers.map((c) => (c.Names && c.Names[0] ? c.Names[0].slice(1) : ''));
  } catch (err) {
    // The list is returned short rather than refused, so one app's failure
    // cannot cost the readable apps their sweep. Named at error level because a
    // short list is indistinguishable from a complete one at every call site:
    // the app is simply absent from what the caller acts on.
    log.error(`appReconciler - cannot list containers, dropping undecryptable apps [${unreadable.map((app) => app.name).join(', ')}]: ${err.message}`);
    return ids;
  }
  unreadable.forEach((app) => {
    const suffix = `_${app.name}`;
    // Docker holds the namespaced name (`flux<component>_<app>`); the readable
    // branch above produces the bare one. One list carries one spelling, so a
    // consumer that compares it against a component name an operator typed
    // matches it, rather than refusing every component of an app whose spec
    // will not decrypt. The consumers that canonicalise on ingest cannot tell
    // the two apart, which is why they coexisted unnoticed.
    dockerNames.filter((name) => name.endsWith(suffix)).forEach((name) => ids.push(canonical(name)));
  });
  return ids;
}

let sweepRetry = null; // the one pending retry of a sweep that could not read the installed apps
let sweepFailed = false; // said once, until a sweep is made

function retrySweep(reason, error) {
  if (stopped || sweepRetry) return;
  if (!sweepFailed) log.error(`appReconciler - the ${reason} sweep could not read the installed apps (${error.message}); trying until it can`);
  sweepFailed = true;
  sweepRetry = setTimeout(() => {
    sweepRetry = null;
    enqueueAll(reason); // eslint-disable-line no-use-before-define
  }, MANAGED_RETRY_MS);
  if (sweepRetry.unref) sweepRetry.unref();
}

/**
 * Enqueue every installed component (hourly tick / reconnect / boot drift). A sweep stands in for
 * the passes and events that were missed before it, so one that cannot read the installed apps is
 * made again until it can.
 * @param {string} [reason]
 * @returns {Promise<void>} Once the sweep is made, or is to be made again.
 */
async function enqueueAll(reason = 'resync') {
  let ids;
  try {
    const res = await appQueryService.installedApps();
    if (res?.status !== 'success') throw new Error(res?.data?.message ?? 'no answer');
    ids = await componentIdsOf(res.data);
  } catch (error) {
    retrySweep(reason, error);
    return;
  }
  clearTimeout(sweepRetry);
  sweepRetry = null;
  sweepFailed = false;
  // canonicalised to the bare component identifier by enqueue
  ids.forEach((id) => enqueue(id));
  fluxEventBus.publish('reconciler:swept', { reason, count: ids.length });
}

/**
 * Ask every component of these apps to restart, and let the normal machinery
 * carry it out.
 *
 * For a caller that knows the node has changed underneath its apps - the address
 * moved, so the containers have to come up on the new one - and knows nothing
 * else about them. Everything an app is made of is worked out here rather than by
 * the caller: which components it has, whether its specs can be read, and what a
 * restart request even is.
 *
 * Durable and paced, deliberately. A generation survives a FluxOS restart part
 * way through, where a docker call issued from the caller is simply lost, and it
 * queues behind the same slot as every other intent instead of racing it. Each
 * request is independent: one component that cannot be recorded must not cost the
 * others theirs.
 *
 * @param {Array<object>} installed Records from appQueryService.installedApps().
 * @param {string} reason Why, for the log.
 * @param {string} [key] What the restart is for: a repeat of the key restarts
 *   nothing again (appsRuntimeState.requestRestart).
 * @returns {Promise<{asked: number, components: number}>} How many components
 *   were asked, of how many.
 */
async function requestRestartOf(installed, reason, key) {
  const ids = await componentIdsOf(installed);
  let asked = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    await applyIntent(id, async () => {
      await appsRuntimeState.requestRestart(id, { key });
    }).then(() => { asked += 1; })
      .catch((err) => log.error(`appReconciler - could not request restart of ${id} (${reason}): ${err.message}`));
  }
  log.info(`appReconciler - restart requested for ${asked}/${ids.length} components (${reason})`);
  return { asked, components: ids.length };
}

// --- controllerDesired seam (written by masterSlave/syncthing deciders) ---

/**
 * A decider (masterSlave election / syncthing readiness) declares the desired
 * run-state of a g:/r: component and triggers enforcement. The decider does its
 * own synchronous data-safety steps (permission-fix) first; this
 * only records intent and enqueues.
 */
function setControllerDesired(rawIdentifier, state, reason) {
  const identifier = canonical(rawIdentifier);
  controllerDesired.set(identifier, state);
  log.info(`appReconciler - controllerDesired[${identifier}] = ${state} (${reason})`);
  fluxEventBus.publish('reconciler:desiredChanged', { identifier, state, reason });
  enqueue(identifier);
}

/**
 * setControllerDesired, returning once the reconcile it causes has run, so the
 * caller can act on what was done rather than on what was asked for.
 * @param {string} rawIdentifier Component identifier.
 * @param {string} state 'running' | 'stopped'
 * @param {string} reason Why, for the log and the event.
 * @returns {Promise<boolean>} False when nothing has acted on it yet - see applyIntent.
 */
async function setControllerDesiredAndWait(rawIdentifier, state, reason) {
  const identifier = canonical(rawIdentifier);
  return applyIntent(identifier, () => {
    controllerDesired.set(identifier, state);
    log.info(`appReconciler - controllerDesired[${identifier}] = ${state} (${reason})`);
    fluxEventBus.publish('reconciler:desiredChanged', { identifier, state, reason });
  }, { awaitPass: true });
}

/**
 * Holds a set of components stopped for a backup or restore, above policy and
 * the election, below the operator lock, and answers from the pass the hold
 * causes: each component is down once that pass has run, or the operation is
 * refused. Nothing waits past that pass - a pass held aside by another operation
 * on the node, a docker that cannot answer, or a stop that failed is a refusal
 * the operator retries. The hold stays whatever the answer; releaseHold lifts it.
 *
 * @param {string[]} rawIds Component identifiers.
 * @returns {Promise<{stopped: boolean, refused: Array<{identifier: string,
 *  reason: 'nodeStarting'|'unavailable'|'busy'|'running'}>}>}
 *  nodeStarting: the boot gate is shut, so no pass ran. unavailable: docker
 *  cannot answer for it. busy: another operation on the node held the pass aside.
 *  running: the pass ran and the container is still up.
 */
async function holdStopped(rawIds) {
  const ids = rawIds.map(canonical);
  const reasons = await Promise.all(ids.map(async (identifier) => {
    const dockerName = dockerService.getAppIdentifier(identifier);
    const passed = await applyIntent(identifier, async () => {
      // Read in the slot, so no pass moves the container between this read and
      // the hold: what was up now is what the operation takes down.
      if ((await dockerActual(identifier)).running) globalState.operationStoppedContainers.add(dockerName);
      operationDesired.set(identifier, 'stopped');
      log.info(`appReconciler - operation hold on ${identifier}: held stopped`);
      fluxEventBus.publish('reconciler:operationHold', { identifier, held: true });
    }, { awaitPass: true });
    if (!passed) return 'nodeStarting';
    const actual = await dockerActual(identifier);
    if (!actual.reachable || actual.indeterminate) return 'unavailable';
    if (!actual.running) return null;
    return isManagedElsewhere(identifier) ? 'busy' : 'running';
  }));
  const refused = ids
    .map((identifier, index) => ({ identifier, reason: reasons[index] }))
    .filter(({ reason }) => reason !== null);
  return { stopped: refused.length === 0, refused };
}

/**
 * Lifts holdStopped's hold. Each component goes where its other inputs put it -
 * an operator-stopped component or a standby stays down - on the pass this
 * enqueues; starting it is the reconciler's, retried as any start is.
 * @param {string[]} rawIds Component identifiers.
 * @returns {Promise<void>} Once the release is written.
 */
async function releaseHold(rawIds) {
  await Promise.all(rawIds.map(canonical).map((identifier) => applyIntent(identifier, () => {
    operationDesired.delete(identifier);
    globalState.operationStoppedContainers.delete(dockerService.getAppIdentifier(identifier));
    log.info(`appReconciler - operation hold on ${identifier}: released`);
    fluxEventBus.publish('reconciler:operationHold', { identifier, held: false });
  })));
}

/**
 * Whether a backup or restore holds this component stopped.
 * @param {string} rawIdentifier
 * @returns {boolean}
 */
function isOperationHeld(rawIdentifier) {
  return operationDesired.get(canonical(rawIdentifier)) === 'stopped';
}

/**
 * Holds a copy being handed back stopped, whatever its mode, until
 * releaseLeavingCopy. Returns once the reconcile it causes has run.
 * @param {string} rawIdentifier Component identifier.
 * @returns {Promise<boolean>} False when nothing has acted on it yet - see applyIntent.
 */
async function holdLeavingCopy(rawIdentifier) {
  const identifier = canonical(rawIdentifier);
  return applyIntent(identifier, () => {
    leavingCopies.add(identifier);
    log.info(`appReconciler - ${identifier} held stopped: a copy being handed back`);
    fluxEventBus.publish('reconciler:desiredChanged', { identifier, state: 'stopped', reason: 'leavingCopy' });
  }, { awaitPass: true });
}

/**
 * Ends holdLeavingCopy's hold; the component's other inputs decide again.
 * @param {string} rawIdentifier Component identifier.
 * @returns {void}
 */
function releaseLeavingCopy(rawIdentifier) {
  const identifier = canonical(rawIdentifier);
  if (!leavingCopies.delete(identifier)) return;
  log.info(`appReconciler - ${identifier} no longer held: the copy stays`);
  enqueue(identifier);
}

/** What a request to run a component came to (setRunningUnlessOperatorStopped). */
const RunRequest = Object.freeze({
  WRITTEN: 'written',
  // the operator has it stopped, and the lock holds it
  OPERATOR_STOPPED: 'operatorStopped',
  // its data is held, and the record holds it: the request comes to the hold's reason
  ...DataHold,
  // the caller's `unless` answered true
  STOOD_DOWN: 'stoodDown',
  // another writer decided while this awaited
  SUPERSEDED: 'superseded',
});

/**
 * Writes a controller opinion decided across awaits, if nothing else decided in
 * the meantime: `writes` is the opinion's write count read before the awaits.
 * @param {string} identifier canonical
 * @param {number} writes
 * @param {'running'|'stopped'} state
 * @returns {boolean} whether it was written
 */
function writeIfUnchanged(identifier, writes, state) {
  if (controllerDesired.writes(identifier) !== writes) return false;
  controllerDesired.set(identifier, state);
  return true;
}

/**
 * Asks for a component to run unless its operator has it stopped, decided in
 * the per-key slot the operator's own writes go through. A desire to run is
 * never written behind the stop lock: an operator stop clears the desire, and a
 * desire written after it would start the component the moment the lock lifted
 * by any route, with no election pass. In the slot, either this lands first and
 * the stop clears it, or the stop lands first and this writes nothing.
 *
 * Another writer's opinion written while the lock was read supersedes it: the
 * other writer decided last.
 * @param {string} rawIdentifier Component identifier.
 * @param {string} reason Why, for the log and the event.
 * @param {object} [options]
 * @param {() => boolean} [options.unless] Asked once the slot is held and again
 *   after the lock is read; true at either writes nothing.
 * @returns {Promise<string>} A RunRequest.
 * @throws When the lock or the hold on its data cannot be read: an unread hold is
 *   not an absent one.
 */
async function setRunningUnlessOperatorStopped(rawIdentifier, reason, { unless = () => false } = {}) {
  const identifier = canonical(rawIdentifier);
  let outcome = RunRequest.SUPERSEDED;
  await applyIntent(identifier, async () => {
    const writes = controllerDesired.writes(identifier);
    if (unless()) {
      outcome = RunRequest.STOOD_DOWN;
      return;
    }
    if (await appsRuntimeState.operatorStoppedOrThrow(identifier)) {
      outcome = RunRequest.OPERATOR_STOPPED;
      return;
    }
    const held = await appsRuntimeState.dataHold(identifier);
    if (held) {
      outcome = held.reason;
      return;
    }
    // `unless` is set from outside the slot, so it is asked again after the reads
    if (unless()) {
      outcome = RunRequest.STOOD_DOWN;
      return;
    }
    if (!writeIfUnchanged(identifier, writes, 'running')) return;
    log.info(`appReconciler - controllerDesired[${identifier}] = running (${reason})`);
    fluxEventBus.publish('reconciler:desiredChanged', { identifier, state: 'running', reason });
    outcome = RunRequest.WRITTEN;
  });
  return outcome;
}

/**
 * Retract the controller's opinion about whether this component should run,
 * leaving every other desired input standing.
 */
function clearControllerDesired(rawIdentifier) {
  const identifier = canonical(rawIdentifier);
  controllerDesired.delete(identifier);
}

/**
 * Whether this process holds a controller opinion for the component. False is
 * "unknown": no decider has spoken since this process started, or an operator
 * stop retracted what one said.
 */
/**
 * Has every component that waited for the syncthing monitor's first pass since FluxOS
 * started looked at again: called by the monitor once that pass has ended.
 */
function foldersRead() {
  const waited = [...awaitingFirstFolderRead];
  awaitingFirstFolderRead.clear();
  // eslint-disable-next-line no-use-before-define
  waited.forEach((identifier) => enqueue(identifier));
}

function hasControllerOpinion(rawIdentifier) {
  return controllerDesired.has(canonical(rawIdentifier));
}

/**
 * @param {string} rawIdentifier Component identifier.
 * @returns {'running'|'stopped'|null} What a decider last declared for the component;
 *   null when none has, or it was cleared.
 */
function controllerOpinion(rawIdentifier) {
  return controllerDesired.get(canonical(rawIdentifier)) ?? null;
}

/**
 * Record a decider's verdict for a component this process holds no opinion on,
 * where the container already matches it.
 *
 * The opinion is in-memory and the container is not: a FluxOS restart leaves a
 * component running (or stopped) where the previous process's decision put it,
 * with no opinion recorded. A decider whose verdict agrees with the container
 * has nothing to actuate, so it never reaches setControllerDesired, which is
 * how a decider changes what the container does. This is how it records the
 * verdict instead. Until one is recorded, every pass takes no action on the
 * component, including a restart the operator asked for.
 *
 * Resolves an unknown opinion only: an existing one is a decision, and only a
 * decision changes it. Checked inside the component's intent slot, against the
 * operator lock and the container as they are now rather than as the decider
 * sampled them - an operator stop that lands mid-pass must not be followed by
 * an adoption that outlives its lock, and a verdict is adopted only while the
 * container still shows it. An opinion written by any writer while those are
 * read decided last, so nothing is adopted (writeIfUnchanged). The slot enqueues
 * a pass on release,
 * which carries out anything that was held for want of an opinion: a pending
 * operator restart.
 *
 * @param {string} rawIdentifier
 * @param {'running'|'stopped'} state
 * @param {string} reason
 * @returns {Promise<boolean>} true if the verdict was recorded.
 */
async function adoptControllerDesired(rawIdentifier, state, reason) {
  const identifier = canonical(rawIdentifier);
  let adopted = false;
  await applyIntent(identifier, async () => {
    const writes = controllerDesired.writes(identifier);
    if (controllerDesired.has(identifier)) return;
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.RECONCILER_BEFORE_ADOPT, identifier);
    try {
      if (await appsRuntimeState.operatorStoppedOrThrow(identifier)) return;
      // a component whose data is held is not adopted as running
      if (state === 'running' && await appsRuntimeState.dataHold(identifier)) return;
    } catch (error) {
      // an unread hold is not an absent one
      log.warn(`appReconciler - ${identifier}: not adopting ${state}, the operator lock or the hold on its data could not be read: ${error.message}`);
      return;
    }
    const actual = await dockerActual(identifier);
    // An unreachable daemon reports the container absent.
    if (!actual.exists || actual.indeterminate) return;
    if (actual.running !== (state === 'running')) return;
    // a writer that decided while this read the lock and docker decided last
    if (!writeIfUnchanged(identifier, writes, state)) return;
    adopted = true;
    log.info(`appReconciler - controllerDesired[${identifier}] = ${state} (adopted: ${reason})`);
    fluxEventBus.publish('reconciler:desiredChanged', {
      identifier, state, reason, adopted: true,
    });
  });
  return adopted;
}

/**
 * Forget every desired input for a component - it is gone, and nothing about it
 * is worth acting on. Removal only: for anything short of that, retract the
 * specific opinion.
 */
function forgetDesiredState(rawIdentifier) {
  const identifier = canonical(rawIdentifier);
  controllerDesired.delete(identifier);
  leavingCopies.delete(identifier);
  // A removed component keeps no failure history: these are keyed by identifier
  // and a reinstall under the same name would otherwise start part-way up the
  // count and reach the sweep sooner than a first failure should - or, for the
  // noted maps, have a new fault swallowed as one already recorded.
  unhandledFailures.delete(identifier);
  volumeFaultNoted.delete(identifier);
  unfinishedRepairs.delete(identifier);
  networkDetachedNoted.delete(identifier);
  networkPrunedNoted.delete(identifier);
  detachedSince.delete(identifier);
}

/**
 * Component identifiers this node is committed to running, from its own state
 * alone. The running containers are the caller's to add - this is the part Docker
 * cannot answer.
 * @returns {string[]}
 */
function committedIdentifiers() {
  const ids = new Set();
  controllerDesired.forEach((state, identifier) => {
    if (state === 'running') ids.add(identifier);
  });
  return [...ids];
}

// --- lifecycle -----------------------------------------------------------

let started = false;

async function start() {
  if (started) return;
  started = true;
  stopped = false;
  operationRegistry.setBeforeRun(passesActingOn);
  stopReleaseWatch = operationRegistry.onReleased(passReleased);
  const stopLoss = globalState.localDatabase.onEdge((edge) => {
    if (edge === Edge.LOSS_CONFIRMED) heldForDatabase = true;
  });
  // Released once the database answers and the app database is current, in either order.
  const releaseIfCurrent = () => {
    if (!heldForDatabase || !globalState.localDatabase.ready || !globalState.appDatabase.ready) return;
    heldForDatabase = false;
    // eslint-disable-next-line no-use-before-define
    drainPending();
  };
  const stopAnswering = globalState.localDatabase.onChange(releaseIfCurrent);
  const stopCurrent = globalState.appDatabase.onChange(releaseIfCurrent);
  stopDatabaseWatch = () => {
    stopLoss();
    stopAnswering();
    stopCurrent();
  };
  // What a hold left undone is taken up once the node is back in service.
  stopServiceWatch = nodeDosState.clearOfDos.onChange((clear) => {
    // eslint-disable-next-line no-use-before-define
    if (clear) enqueueAll('inService').catch((err) => log.error(`appReconciler - reconciling back in service: ${err.message}`));
  });
  await globalState.waitForBootContainerStateSettled();
  // drain everything enqueued during boot now that daemon/DB are ready
  drainPending();
}

/**
 * Runs every pass held, unless passes are still held.
 * @returns {void}
 */
function drainPending() {
  if (!globalState.bootContainerStateSettled || heldForDatabase) return;
  const pending = [...bootPending];
  bootPending.clear();
  pending.forEach((id) => enqueue(id));
}

/**
 * Stop reconciling: nothing is enqueued or retried until the next start(). A pass
 * already running finishes, and schedules nothing.
 */
function stop() {
  started = false;
  stopped = true;
  operationRegistry.setBeforeRun(null);
  stopReleaseWatch?.();
  stopReleaseWatch = null;
  stopServiceWatch?.();
  stopServiceWatch = null;
  awaitingRelease.clear();
  awaitingPolicy.clear();
  clearTimeout(sweepRetry);
  sweepRetry = null;
  backoffTimers.forEach((t) => clearTimeout(t));
  backoffTimers.clear();
  unhandledFailures.clear();
  inFlight.clear();
  dirty.clear();
  bootPending.clear();
  stopDatabaseWatch?.();
  stopDatabaseWatch = null;
  heldForDatabase = false;
}

module.exports = {
  RunRequest,
  enqueue,
  passesActingOn,
  applyIntent,
  enqueueAll,
  requestRestartOf,
  setControllerDesired,
  clearControllerDesired,
  hasControllerOpinion,
  controllerOpinion,
  foldersRead,
  adoptControllerDesired,
  forgetDesiredState,
  setControllerDesiredAndWait,
  holdLeavingCopy,
  releaseLeavingCopy,
  setRunningUnlessOperatorStopped,
  holdStopped,
  releaseHold,
  isOperationHeld,
  committedIdentifiers,
  start,
  stop,
  // The one answer to "what is this container actually doing" - it probes the
  // daemon rather than pattern-matching an inspect error, so it can tell docker
  // being unreachable from the container being gone. Anything that acts on a
  // container's run state needs that distinction, not just the reconciler.
  dockerActual,
  // What the reconciler would do with this component now, for a caller that has
  // to report an operator command's outcome truthfully.
  desiredRunState,
  // What an app is actually made of. Enterprise specs keep their component names
  // inside an encrypted blob, so reading `compose` off a stored spec yields an
  // empty list and silently addresses nothing - which is why every caller that
  // needs an app's components asks here rather than working it out again.
  componentIdsOf,
  // exposed for tests
  reconcile,
  policyAllowsRun,
  getRestartPolicy,
};
