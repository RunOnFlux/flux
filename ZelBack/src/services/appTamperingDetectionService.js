const config = require('config');
const os = require('os');
const fs = require('fs').promises;
const log = require('../lib/log');
const dbHelper = require('./dbHelper');
const messageHelper = require('./messageHelper');
const generalService = require('./generalService');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const { localAppsInformation } = require('./utils/appConstants');

// All tamper-feature behaviour (incident rollup, boot identity, severities)
// deliberately lives inside this service rather than at the emitting call
// sites: the call sites (appReconciler, crontabAndMountsCleanup,
// syncthingFolderStateMachine) sit in files under heavy parallel rework on the
// v9 branch, while this file is identical across branches. Centralizing here
// keeps the feature rebase-safe and guarantees every emitter gets the same
// semantics without call-site edits. Call sites still pass plain
// (appName, eventType, details); everything else is derived here.

const tamperingEventsCollection = config.database.local.collections.appTamperingEvents;
const nodeStartupTrackerCollection = config.database.local.collections.nodeStartupTracker;

const STARTUP_MARKER_KEY = 'lastStartup';
const BOOT_HISTORY_KEY = 'bootHistory';
// ~200 boots covers >1 month even at the fastest observed abusive reboot
// cadence (~4h), comfortably beyond the collection's 30-day event TTL.
const BOOT_HISTORY_MAX = 200;

// One incident document per (appName, eventType) per hour bucket. The
// reconciler re-attempts a failed recreation on a seconds-scale backoff and
// re-sweeps hourly, so a single persistent fault used to insert hundreds of
// rows for one incident; the rollup collapses those into a count. The time
// bucket is load-bearing: keyed on bootId alone, a node up for weeks would
// fold every same-type event across that whole span into one document,
// erasing distinct incidents.
const INCIDENT_BUCKET_MS = 60 * 60 * 1000;

// Per-type severity, stamped on each incident at write time so scoring reads
// stored values rather than re-deriving them. recreation_failed is an
// operational fault (registry, image pull, disk) — recorded for visibility
// but zero-weighted, because punishing it would penalize honest nodes for
// infra noise. container_vanished weighs highest:
// containers persist as `exited` across a clean reboot, so a
// positively-confirmed missing container is the strongest local indicator of
// host-side interference this data has. The mount/volume/network types carry
// low weight because they cannot distinguish interference from an unhealthy
// host — fleet-wide they are dominated by persistent faults on broken nodes —
// and a persistent fault re-records in every hourly bucket, so anything real
// accumulates weight without needing a high per-incident severity.
// volume_host_fault is the same class as recreation_failed: a volume that
// could not be mounted for a reason that describes the HOST - no loop device,
// a disk the kernel remounted read-only, a mount table that would not read.
// Recorded so the population is visible and can be counted fleet-wide, and
// weighted zero because none of it is the operator's doing. Nothing acts on
// it today; whether a node that cannot mount volumes at all should be taken
// out of service is a question this data is here to answer.
//
// volume_unreadable is that class too: it is recorded when no process on the
// node, root included, could read a volume, which describes what this node can
// SEE and not what anyone did to it. Weighted zero for the same reason, and
// recorded for the same one - the population is worth counting.
const EVENT_SEVERITY = {
  container_vanished: 3,
  network_pruned: 1,
  network_detached: 1,
  mount_vanished: 1,
  volume_missing: 1,
  volume_image_unrecognised: 1,
  // Not an oversight beside volume_image_unrecognised's 1: an image found away
  // from its record is adopted rather than refused (refusing strands real
  // data), and a legitimately re-created volume cannot be told from a
  // substitution here - both arrive with a fresh UUID. Counted, not scored: a
  // weight would fall on the re-creation too, and adoption makes it fire once
  // regardless, not accumulate.
  volume_image_moved: 0,
  volume_unreadable: 0,
  recreation_failed: 0,
  volume_host_fault: 0,
};

// The one mapping from a mount fault's reason to the event it is recorded as.
// The startup sweep and the reconciler both classify through this, so a fault
// reads the same whichever met it, and a fleet query for an event sees every
// node rather than only those that met it at boot. A reason may carry a
// ': detail' suffix; the stem before it selects the event.
const VOLUME_FAULT_EVENTS = {
  volume_file_missing: 'volume_missing',
  volume_image_unrecognised: 'volume_image_unrecognised',
  // No filesystem where a recorded image should be is that image overwritten.
  mount_failed: 'volume_image_unrecognised',
  // The mountpoint is a file, not a directory: something replaced it.
  mount_point_not_a_directory: 'mount_vanished',
  // The rest describe the host or this node's own state, not the operator's
  // doing, so they weigh nothing: a read-only disk, no loop device, a refused
  // mount, a mountpoint that could not be made, a mount table or record that
  // would not read, an install that never finished formatting its volume.
  host_filesystem_readonly: 'volume_host_fault',
  mount_point_unavailable: 'volume_host_fault',
  mount_table_unreadable: 'volume_host_fault',
  candidate_path_unreadable: 'volume_host_fault',
  record_unreadable: 'volume_host_fault',
  loop_unavailable: 'volume_host_fault',
  mount_host_refused: 'volume_host_fault',
  volume_incomplete_install: 'volume_host_fault',
  // the filesystem the image was recorded on is not mounted
  host_filesystem_absent: 'volume_host_fault',
  // A filesystem a shrink in place left part shrunk, when a FluxOS restart cut it short, that
  // e2fsck does not repair.
  volume_check_failed: 'volume_host_fault',
  // The filesystem did not take the flag that fixes the volume's top folder.
  top_folder_not_fixed: 'volume_host_fault',
  // The check of a volume that did not mount, or whose shrink was cut short, did not finish.
  volume_check_unfinished: 'volume_host_fault',
  // A damaged filesystem, which the check FluxOS makes by itself does not make whole.
  volume_damaged: 'volume_host_fault',
  // FluxOS deleted the image itself, in a teardown a restart cut short, or owes
  // the component a volume it has not finished making: no fault.
  volume_removed_by_fluxos: null,
  volume_owed: null,
  // FluxOS is making or resizing the volume, and mounts it itself.
  volume_reshaping: null,
  // FluxOS is checking the volume's filesystem.
  volume_checking: null,
  // The volume holds none of its app's data, and what becomes of its folder is not settled yet.
  volume_data_not_established: null,
  // The look at a volume could not be ended, and it is not mounted in place meanwhile.
  volume_look_not_ended: 'volume_host_fault',
};

/**
 * The tampering event a mount fault is recorded as, from its reason.
 *
 * @param {string} reason a reason from ensureAppVolumeMounted, with or without
 *   a ': detail' suffix
 * @returns {string|null} the event type, null for a reason that records none;
 *   mount_vanished for a reason not named above
 */
function classifyVolumeFault(reason) {
  const stem = String(reason).split(':')[0];
  return Object.hasOwn(VOLUME_FAULT_EVENTS, stem) ? VOLUME_FAULT_EVENTS[stem] : 'mount_vanished';
}

const EVENTS_DEFAULT_LIMIT = 500;
const EVENTS_MAX_LIMIT = 1000;

// Identity lookups are best-effort: an event must still record while the
// daemon is down, just unattributed. Failures back off rather than hammering
// a dead daemon on every event.
const IDENTITY_RETRY_MS = 5 * 60 * 1000;
const ATTRIBUTION_TTL_MS = 60 * 60 * 1000;
// The boot-sweep harvest (mount/volume checks) fires before fluxd's RPC is
// up, so without a later pass its incidents would systematically carry null
// identity. The backfill retries on this interval until the daemon answers,
// stamps every unattributed incident, and stops.
const IDENTITY_BACKFILL_INTERVAL_MS = 5 * 60 * 1000;

// Boot context, set by checkNodeReboot() during startup. serviceManager awaits
// checkNodeReboot() before starting any tamper-event emitter (reconciler,
// mount/crontab sweep, syncthing), so recordEvent sees a real bootId in normal
// operation. The 'unknown' fallback only covers a host where boot_id itself is
// unreadable.
let currentBootId = null;

let nodeIdentityCache = null;
let identityRetryAfterMs = 0;
let identityBackfillTimer = null;
const appAttributionCache = new Map(); // appName -> { ownerZelid, appHash, cachedAt }

/**
 * Returns true when a Docker/daemon error message indicates a missing network
 * (as opposed to an unrelated error that merely contains the word "network").
 * @param {string} errorMessage
 * @returns {boolean}
 */
function isNetworkMissingError(errorMessage) {
  if (!errorMessage) return false;
  const msg = String(errorMessage).toLowerCase();
  if (!msg.includes('network')) return false;
  return (
    msg.includes('not found')
    || msg.includes('no such')
    || msg.includes('does not exist')
    || msg.includes('missing')
  );
}

/**
 * Node identity (collateral outpoint, ip, operator pubkey/payout) from the
 * daemon's own fluxnode status, cached for the process lifetime. Returns null
 * while the daemon is unreachable — events record unattributed and the next
 * event after the backoff retries.
 * @returns {Promise<object|null>}
 */
async function getNodeIdentity() {
  if (nodeIdentityCache) return nodeIdentityCache;
  if (Date.now() < identityRetryAfterMs) return null;
  try {
    const status = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
    if (!status || status.status !== 'success' || !status.data) {
      throw new Error('fluxnode status unavailable');
    }
    const node = status.data;
    let nodeTxid = node.txhash ?? null;
    let nodeOutidx = node.outidx ?? null;
    if ((nodeTxid === null || nodeOutidx === null) && node.collateral) {
      const collateralInfo = generalService.getCollateralInfo(node.collateral);
      nodeTxid = collateralInfo.txhash;
      nodeOutidx = collateralInfo.txindex;
    }
    nodeIdentityCache = {
      nodeTxid,
      // getfluxnodestatus returns outidx as a string; keep the stored type
      // numeric so fleet-level queries never juggle '0' vs 0
      nodeOutidx: nodeOutidx === null ? null : Number(nodeOutidx),
      nodeIp: node.ip ?? null,
      pubkey: node.pubkey ?? null,
      paymentAddress: node.payment_address ?? null,
    };
    return nodeIdentityCache;
  } catch (error) {
    // A concurrent caller (or the backfill) may have populated the cache while
    // this RPC was in flight; prefer that over returning null and writing an
    // unattributed row the one-shot backfill may already have stopped covering.
    if (nodeIdentityCache) return nodeIdentityCache;
    identityRetryAfterMs = Date.now() + IDENTITY_RETRY_MS;
    log.debug(`appTamperingDetection - node identity unavailable: ${error.message}`);
    return null;
  }
}

/**
 * Stamp node/operator identity onto incidents that recorded while the daemon
 * was unreachable, retrying every IDENTITY_BACKFILL_INTERVAL_MS until it
 * answers, then stopping for good. Keyed off nodeTxid: null — identity is
 * constant for the life of the process, so one pass settles everything
 * written before the daemon came up. Safe to call repeatedly (single timer).
 */
function startIdentityBackfill() {
  if (identityBackfillTimer) return;
  const attempt = async () => {
    try {
      const identity = await getNodeIdentity();
      if (!identity || !identity.nodeTxid) return; // daemon not ready — next tick retries
      const db = dbHelper.databaseConnection();
      if (!db) return;
      const database = db.db(config.database.local.database);
      const result = await dbHelper.updateInDatabase(
        database,
        tamperingEventsCollection,
        { schemaVersion: { $gte: 1 }, nodeTxid: null },
        {
          $set: {
            nodeTxid: identity.nodeTxid,
            nodeOutidx: identity.nodeOutidx,
            nodeIp: identity.nodeIp,
            pubkey: identity.pubkey,
            paymentAddress: identity.paymentAddress,
          },
        },
      );
      const updated = result?.modifiedCount ?? 0;
      if (updated > 0) log.info(`appTamperingDetection - backfilled identity onto ${updated} incident(s)`);
      clearInterval(identityBackfillTimer);
      identityBackfillTimer = null;
    } catch (error) {
      log.debug(`appTamperingDetection - identity backfill attempt failed: ${error.message}`);
    }
  };
  identityBackfillTimer = setInterval(attempt, IDENTITY_BACKFILL_INTERVAL_MS);
  if (identityBackfillTimer.unref) identityBackfillTimer.unref();
  attempt();
}

/**
 * Reduce an emitted app name to the main app name used in the installed-apps
 * database. Call sites pass either a spec name ('MyApp') or a docker
 * identifier ('fluxcomponent_MyApp' / 'zelMyApp'); component and app names
 * are alphanumeric, so everything after the first underscore is the app.
 * @param {string} appName
 * @returns {string}
 */
function deriveMainAppName(appName) {
  let name = appName;
  if (name.startsWith('zel')) name = name.slice(3);
  else if (name.startsWith('flux')) name = name.slice(4);
  const underscore = name.indexOf('_');
  if (underscore !== -1) name = name.slice(underscore + 1);
  return name;
}

/**
 * Owner/spec-hash attribution for an app from the local installed-apps
 * database, cached per emitted name. Tries the name as passed first (a real
 * app name may itself start with 'flux'), then the derived main app name.
 * Null fields when the app cannot be found; rejects when the installed apps
 * cannot be read.
 * @param {string} appName - Name exactly as passed by the emitter
 * @returns {Promise<object|null>}
 */
async function getAppAttribution(appName) {
  if (!appName) return null;
  const cached = appAttributionCache.get(appName);
  if (cached && Date.now() - cached.cachedAt < ATTRIBUTION_TTL_MS) return cached;
  const db = dbHelper.databaseConnection();
  if (!db) throw new Error('no database connection');
  const appsDatabase = db.db(config.database.appslocal.database);
  const projection = { projection: { _id: 0, owner: 1, hash: 1 } };
  let app = await dbHelper.findOneInDatabase(
    appsDatabase, localAppsInformation, { name: appName }, projection,
  );
  if (!app) {
    const mainName = deriveMainAppName(appName);
    if (mainName !== appName) {
      app = await dbHelper.findOneInDatabase(
        appsDatabase, localAppsInformation, { name: mainName }, projection,
      );
    }
  }
  const attribution = {
    ownerZelid: app?.owner ?? null,
    appHash: app?.hash ?? null,
    cachedAt: Date.now(),
  };
  appAttributionCache.set(appName, attribution);
  return attribution;
}

// The delays before incidents that could not be written are written again, by
// attempt; the last repeats until they are. At most PENDING_INCIDENTS_MAX wait,
// the oldest going first. A retry is idempotent for the score: it sums one
// severity per incident document, whatever its count.
const INCIDENT_RETRY_MS = [30 * 1000, 60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];
const PENDING_INCIDENTS_MAX = 500;
const pendingIncidents = [];
let incidentRetryTimer = null;

/**
 * Writes one observation onto its incident rollup. Rejects when the database
 * does not answer.
 * @param {object} observation From recordEvent.
 * @returns {Promise<void>}
 */
async function writeIncident(observation) {
  const {
    appName, eventType, details, at, bootId, uptimeSec,
  } = observation;
  const db = dbHelper.databaseConnection();
  if (!db) throw new Error('no database connection');
  const database = db.db(config.database.local.database);
  const incidentKey = `${bootId ?? 'unknown'}:${Math.floor(at.getTime() / INCIDENT_BUCKET_MS)}`;
  const [identity, attribution] = await Promise.all([
    getNodeIdentity(),
    getAppAttribution(appName),
  ]);
  const query = { appName, eventType, incidentKey };
  const update = {
    $setOnInsert: {
      schemaVersion: 1,
      appName,
      eventType,
      incidentKey,
      severity: EVENT_SEVERITY[eventType] ?? 0,
      bootId,
      uptimeSecAtEvent: uptimeSec,
      firstSeen: at,
      detailsSample: details,
      nodeTxid: identity?.nodeTxid ?? null,
      nodeOutidx: identity?.nodeOutidx ?? null,
      nodeIp: identity?.nodeIp ?? null,
      pubkey: identity?.pubkey ?? null,
      paymentAddress: identity?.paymentAddress ?? null,
      ownerZelid: attribution?.ownerZelid ?? null,
      appHash: attribution?.appHash ?? null,
    },
    $set: { lastSeen: at },
    $inc: { count: 1 },
  };
  let result;
  try {
    result = await dbHelper.findOneAndUpdateInDatabase(
      database, tamperingEventsCollection, query, update, { upsert: true },
    );
  } catch (error) {
    // Two concurrent upserts racing on a brand-new incident key can trip
    // the unique index; the loser retries once and lands as the increment.
    if (error && error.code === 11000) {
      result = await dbHelper.findOneAndUpdateInDatabase(
        database, tamperingEventsCollection, query, update, { upsert: true },
      );
    } else {
      throw error;
    }
  }
  // Insert detection across driver result shapes: v6 returns the pre-image
  // doc or null; older shapes return { value, lastErrorObject }.
  const inserted = !result || result.value === null || result?.lastErrorObject?.updatedExisting === false;
  if (inserted) {
    log.info(`appTamperingDetection - recorded ${eventType} for ${appName}`);
  } else {
    log.debug(`appTamperingDetection - ${eventType} for ${appName} repeated, incident count incremented`);
  }
}

/**
 * Writes the pending incidents in order, stopping at the first that fails and
 * trying again after the next delay.
 * @param {number} attempt How many flushes failed before this one.
 * @returns {Promise<void>}
 */
async function flushPendingIncidents(attempt) {
  incidentRetryTimer = null;
  while (pendingIncidents.length) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await writeIncident(pendingIncidents[0]);
      pendingIncidents.shift();
    } catch (error) {
      scheduleIncidentRetry(attempt + 1);
      return;
    }
  }
  log.info('appTamperingDetection - pending incidents written');
}

function scheduleIncidentRetry(attempt) {
  if (incidentRetryTimer) return;
  const delay = INCIDENT_RETRY_MS[Math.min(attempt, INCIDENT_RETRY_MS.length - 1)];
  incidentRetryTimer = setTimeout(flushPendingIncidents, delay, attempt);
  if (incidentRetryTimer.unref) incidentRetryTimer.unref();
}

/**
 * Record a tampering event as an incident rollup (schemaVersion 1).
 * One document per (appName, eventType, incidentKey) where incidentKey is
 * the boot_id plus an hourly time bucket; repeat calls increment `count` and
 * advance `lastSeen`, so retry storms collapse while the incident keeps its
 * full observation tally. Each document carries node identity, operator
 * identity, app attribution and severity so fleet-level consumers can
 * attribute and weigh it without joining local state.
 * Documents expire 30 days after lastSeen (TTL index).
 * An event that cannot be written waits in memory and is written later
 * (INCIDENT_RETRY_MS), under the time it was seen.
 * @param {string} appName - Application name
 * @param {string} eventType - One of the EVENT_SEVERITY keys
 * @param {string} details - Free-text context (stored once per incident)
 */
async function recordEvent(rawAppName, eventType, details) {
  // Stored under the app's own name whatever a caller addressed it by. The
  // boot sweep walks docker component identifiers and the reconciler works
  // in app names, so without this the same fault on the same app lands in
  // two rows and getEvents, which matches the name exactly, finds one of
  // them. Idempotent: an app name carries neither the prefix nor the
  // component part this strips.
  const observation = {
    appName: deriveMainAppName(rawAppName),
    eventType,
    details,
    at: new Date(),
    bootId: currentBootId,
    uptimeSec: Math.round(os.uptime()),
  };
  try {
    await writeIncident(observation);
  } catch (error) {
    log.error(`appTamperingDetection - failed to record event, written again later: ${error.message}`);
    if (pendingIncidents.length >= PENDING_INCIDENTS_MAX) {
      const dropped = pendingIncidents.shift();
      log.warn(`appTamperingDetection - ${PENDING_INCIDENTS_MAX} incidents wait to be written, dropping ${dropped.eventType} for ${dropped.appName}`);
    }
    pendingIncidents.push(observation);
    scheduleIncidentRetry(0);
  }
}

/**
 * GET API handler. Returns tampering incidents, optionally filtered by
 * appname, most recent first. Results are capped: the route is public, so an
 * uncapped no-arg query would dump the whole collection to anyone. Documents
 * include _id as a stable paging/identity key.
 * Route: GET /apps/tamperingevents/:appname? (query: ?limit=1..1000)
 * @param {object} req - Express request
 * @param {object} res - Express response
 */
async function getEvents(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    // The route is public: coerce to a string so a bracket-notation query
    // (?appname[$gt]=) can't smuggle a Mongo operator object into the filter.
    if (appname !== undefined && appname !== null) appname = String(appname);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isNaN(requestedLimit)
      ? EVENTS_DEFAULT_LIMIT
      : Math.min(Math.max(requestedLimit, 1), EVENTS_MAX_LIMIT);
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.local.database);
    const query = appname ? { appName: appname } : {};
    const options = { sort: { lastSeen: -1, detectedAt: -1 }, limit };
    const results = await dbHelper.findInDatabase(
      database, tamperingEventsCollection, query, options,
    );
    const message = messageHelper.createDataMessage(results);
    res.json(message);
  } catch (error) {
    log.error(`appTamperingDetection - getEvents error: ${error.message}`);
    const errMessage = messageHelper.createErrorMessage(error.message);
    res.json(errMessage);
  }
}

/**
 * Startup check: distinguishes a genuine machine reboot from a mere process
 * restart using the kernel boot identity (/proc/sys/kernel/random/boot_id — a
 * UUID regenerated on every boot, stable across process restarts). On a
 * genuine reboot it appends the boot to a rolling history in
 * nodestartuptracker so consumers can derive a reboot rate/cadence.
 *
 * This replaces a wall-clock `frequent_restart` heuristic that measured
 * process-start gaps: a crash-loop or the serviceManager boot-retry looked
 * like a reboot (false positive), any reboot cycle slower than its 1h window
 * was invisible (false negative), and clock skew across a hard reboot both
 * evaded it and reset its baseline. boot_id comparison is immune to all three.
 *
 * The AppSyncOrchestrator heartbeat doc (same collection) also carries a
 * machineBootId, but it is written only once that service starts — later in
 * boot than this check runs — and is owned by it; reading it here would tie
 * correctness to startup ordering. This service owns its own marker instead.
 */
async function checkNodeReboot() {
  try {
    const db = dbHelper.databaseConnection();
    if (!db) {
      log.warn('appTamperingDetection - DB not available, skipping reboot check');
      return;
    }
    const database = db.db(config.database.local.database);

    // Pre-schema rows (no schemaVersion) are row-per-observation noise with
    // no identity, severity or dedup — nothing consumes them, but the public
    // API would keep serving them for up to 30 days of TTL. Sweeping them at
    // startup gives an upgraded node an honest collection from its first
    // boot. A no-op on every boot after that; removable once the fleet has
    // upgraded past the incident schema.
    try {
      await dbHelper.removeDocumentsFromCollection(
        database, tamperingEventsCollection, { schemaVersion: { $exists: false } },
      );
    } catch (error) {
      log.warn(`appTamperingDetection - pre-schema row purge failed: ${error.message}`);
    }

    // Started here (not lazily from recordEvent) so incidents written during
    // boot — the boot-sweep mount/volume harvest fires before fluxd's RPC is
    // up — get their identity even on a node quiet enough that no later event
    // ever triggers a lookup.
    startIdentityBackfill();

    let bootId = null;
    try {
      const bootIdPath = config.system?.bootIdPath ?? '/proc/sys/kernel/random/boot_id';
      bootId = (await fs.readFile(bootIdPath, 'utf8')).trim();
    } catch (error) {
      bootId = null;
    }
    if (!bootId) {
      // Without a boot identity, reboot vs restart is guesswork — recording
      // anything here would reintroduce the noise this check exists to remove.
      log.warn('appTamperingDetection - boot_id unreadable, skipping reboot check');
      return;
    }
    currentBootId = bootId;

    const now = new Date();
    // The machine's boot moment (uptime-derived): cadence consumers want the
    // boot period itself, free of FluxOS's variable start lag.
    const bootedAt = new Date(now.getTime() - Math.round(os.uptime() * 1000));
    await recordBootUntilWritten(now, bootedAt);
  } catch (error) {
    log.error(`appTamperingDetection - checkNodeReboot failed: ${error.message}`);
  }
}

// The delays before a boot that could not be recorded is recorded again, by
// attempt; the last repeats until it is.
const BOOT_RECORD_RETRY_MS = [30 * 1000, 60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

/**
 * Records the boot this process runs in: in the boot history the first time
 * its boot_id is seen there, and as the startup marker. Repeating it records
 * nothing twice.
 * @param {Date} now When FluxOS first saw this boot.
 * @param {Date} bootedAt When the machine booted.
 * @returns {Promise<void>}
 */
async function recordBoot(now, bootedAt) {
  const database = dbHelper.databaseConnection().db(config.database.local.database);
  const previous = await dbHelper.findOneInDatabase(
    database, nodeStartupTrackerCollection, { _id: STARTUP_MARKER_KEY },
  );
  const previousBootId = previous && previous.bootId ? previous.bootId : null;

  if (previousBootId !== currentBootId) {
    // First sighting of this boot_id: genuine reboot, first run, or upgrade
    // from the pre-boot_id marker. All three land in the boot history; a
    // same-boot_id process restart does not, keeping the history a record
    // of machine boots rather than FluxOS restarts.
    const history = await dbHelper.findOneInDatabase(
      database, nodeStartupTrackerCollection, { _id: BOOT_HISTORY_KEY },
    );
    if (!(history?.boots ?? []).some((boot) => boot.bootId === currentBootId)) {
      await dbHelper.findOneAndUpdateInDatabase(
        database,
        nodeStartupTrackerCollection,
        { _id: BOOT_HISTORY_KEY },
        { $push: { boots: { $each: [{ bootId: currentBootId, bootedAt, at: now }], $slice: -BOOT_HISTORY_MAX } } },
        { upsert: true },
      );
    }
    if (previousBootId) {
      log.info(`appTamperingDetection - machine reboot: boot_id ${previousBootId.slice(0, 8)} -> ${currentBootId.slice(0, 8)}`);
    }
  }

  await dbHelper.findOneAndUpdateInDatabase(
    database,
    nodeStartupTrackerCollection,
    { _id: STARTUP_MARKER_KEY },
    { $set: { at: now, bootId: currentBootId } },
    { upsert: true },
  );
}

/**
 * recordBoot, run again after BOOT_RECORD_RETRY_MS until it succeeds.
 * @param {Date} now
 * @param {Date} bootedAt
 * @param {number} [attempt]
 * @returns {Promise<void>}
 */
async function recordBootUntilWritten(now, bootedAt, attempt = 0) {
  try {
    await recordBoot(now, bootedAt);
  } catch (error) {
    const delay = BOOT_RECORD_RETRY_MS[Math.min(attempt, BOOT_RECORD_RETRY_MS.length - 1)];
    log.error(`appTamperingDetection - this boot could not be recorded, retrying in ${Math.round(delay / 1000)}s: ${error.message}`);
    const timer = setTimeout(recordBootUntilWritten, delay, now, bootedAt, attempt + 1);
    if (timer.unref) timer.unref();
  }
}

/**
 * Merge duplicate incident rollups, then assert the unique index they need.
 *
 * The rollup keys on (appName, eventType, incidentKey) and each doc carries a
 * `count` recordEvent increments. A node upgrading from before the unique index
 * - or two recorders racing on a fresh key before it existed - can hold two
 * rollups for one incident, and the unique build then fails on that dirty data.
 * Dropping one would UNDERCOUNT the incident, so this sums the counts and keeps
 * the widest firstSeen/lastSeen window rather than deduping blindly - which is
 * why it lives here, with the collection, instead of as a generic ensureIndex
 * recovery. Built before the boot sweeps record their own incidents, so the
 * unique index the upsert relies on is already in place.
 *
 * Low-stakes local telemetry on a 30-day TTL, so a failure logs and is left for
 * the next boot rather than wedging startup.
 */
async function prepareIncidentRollup() {
  try {
    const db = dbHelper.databaseConnection();
    if (!db) {
      log.warn('appTamperingDetection - DB not available, skipping incident rollup preparation');
      return;
    }
    const database = db.db(config.database.local.database);
    const rollups = await dbHelper.findInDatabase(database, tamperingEventsCollection, { incidentKey: { $exists: true } });

    const byKey = new Map();
    // eslint-disable-next-line no-restricted-syntax
    for (const doc of rollups) {
      // NUL as the separator, written as an escape: it cannot occur in any of the
      // three parts, so no combination of them can collide on one key. The raw
      // byte in the source classifies the whole file as binary, and grep then
      // finds nothing in it while reporting success.
      const key = `${doc.appName}\x00${doc.eventType}\x00${doc.incidentKey}`;
      const group = byKey.get(key) || [];
      group.push(doc);
      byKey.set(key, group);
    }

    // eslint-disable-next-line no-restricted-syntax
    for (const [, group] of byKey) {
      if (group.length <= 1) continue;
      const query = { appName: group[0].appName, eventType: group[0].eventType, incidentKey: group[0].incidentKey };
      const newest = group.slice().sort((a, b) => new Date(b.lastSeen || 0).getTime() - new Date(a.lastSeen || 0).getTime())[0];
      const earliest = group.reduce((min, d) => (new Date(d.firstSeen || 0) < new Date(min) ? d.firstSeen : min), newest.firstSeen);
      const merged = {
        ...newest,
        count: group.reduce((sum, d) => sum + (d.count || 0), 0),
        firstSeen: earliest,
        lastSeen: newest.lastSeen,
      };
      delete merged._id;
      log.warn(`appTamperingDetection - merged ${group.length} duplicate incident rollups for ${query.appName}/${query.eventType} (count=${merged.count})`);
      // The merge lands on one rollup before the others go, so a failure part way
      // leaves duplicates for the next boot to merge, never the incident lost.
      // eslint-disable-next-line no-await-in-loop
      await dbHelper.updateOneInDatabase(database, tamperingEventsCollection, { _id: newest._id }, { $set: merged });
      // eslint-disable-next-line no-await-in-loop
      await dbHelper.removeDocumentsFromCollection(database, tamperingEventsCollection, { ...query, _id: { $ne: newest._id } });
    }

    await database.collection(tamperingEventsCollection).createIndex(
      { appName: 1, eventType: 1, incidentKey: 1 },
      { unique: true, partialFilterExpression: { incidentKey: { $exists: true } }, name: 'incident_upsert' },
    );
  } catch (error) {
    log.error(`appTamperingDetection - failed to prepare incident rollup: ${error.message}`);
  }
}

module.exports = {
  recordEvent,
  classifyVolumeFault,
  getEvents,
  isNetworkMissingError,
  checkNodeReboot,
  prepareIncidentRollup,
  startIdentityBackfill,
  deriveMainAppName,
  EVENT_SEVERITY,
  INCIDENT_BUCKET_MS,
  IDENTITY_BACKFILL_INTERVAL_MS,
  BOOT_HISTORY_MAX,
};
