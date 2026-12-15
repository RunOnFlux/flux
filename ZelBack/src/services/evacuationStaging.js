// A node found unfit to serve the network is moved off it in three stages:
//
//   HOLD   it stops accepting NEW apps. Immediate, and it deletes nothing.
//   EVACUATE  it gives up one app at a time, and only ones another host
//          demonstrably holds. Each departure leaves the app one short, the
//          spawner replaces it on a node that is not held, and that is what
//          releases the next holder. The removing is done by the single
//          give-up-an-app pass in advancedWorkflows; a staging owns only the
//          window and the pacing.
//   DOS    once the node runs nothing, the sticky DOS goes on. By then
//          removeAllAppsLocally has nothing to find.
//
// DOS >= 100 is not a mark: it makes nodeStatusMonitor and appStartupManager
// `rm -rf` every app directory and volume on the box. Reaching that state only
// on an empty node is the whole point of the staging.
//
// Each reason a node is unfit is its own EvacuationStaging, with its own
// verdict, placement hold, sticky DOS and settling window, so each is reported
// and lifted on its own terms. The give-up pass reads them together through
// this module: a node evacuating for two reasons hands back one app per
// departure interval, not one per reason.

const config = require('config');
const log = require('../lib/log');
const dbHelper = require('./dbHelper');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const nodeDosState = require('./nodeDosState');
const { appSyncEvents, EVENTS: SYNC_EVENTS } = require('./utils/appSyncEvents');
const operationRegistry = require('./utils/operationRegistry');
const fluxEventBus = require('./utils/fluxEventBus');
const handbackTurns = require('./utils/handbackTurns');

// A node may hand an app back only in a turn it owns. Turns are cut from block
// time, TURN_MS each, and a turn belongs to whichever holder of the app has the
// lowest hash of the turn number and its signing key. Block time and keys are
// the same on every node and no holder can move either, so two holders that
// count each other compute the same owner, whenever each started looking and
// whatever either announces.
//
// The holders are the ones the app's own signed announcements name - see
// messageStore.signedHoldersOf - never the location table, which unsigned
// evictions can trim differently on different nodes.
//
// A node acts only on the SECOND pass of a turn it owns: one whose previous
// pass also fell in that turn. A late pass is judged at its due block's time
// and still decides before the next pass block exists, so a whole pass always
// separates two holders acting, and a departure has that pass to reach every
// other holder before the next owner reads the count.
const TURN_MS = config.fluxapps.handbackTurnMs;

const startupCollection = config.database.local.collections.nodeStartupTracker;

// Every staging this process has made, read together by the give-up pass.
const stagings = new Set();

// Whether this node yet knows what it is running. Starts false and is only
// raised by the orchestrator's own signal - the same one appSpawner waits on.
// globalState.spawnerPaused is NOT this signal: it initialises to false, so
// reading it would report a freshly booted node as ready, and an app list read
// then is not evidence of an empty node.
let nodeReady = false;
appSyncEvents.on(SYNC_EVENTS.SPAWNER_READY, () => { nodeReady = true; });
appSyncEvents.on(SYNC_EVENTS.READINESS_LOST, () => { nodeReady = false; });

/**
 * Milliseconds on the monotonic clock. The departure interval reads this
 * rather than the wall clock, so an NTP step cannot serve it against time that
 * did not pass. The backward step matters too: this runs on a box its own
 * operator administers, and the operator has an incentive to stall the drain.
 * The queue turns read neither clock: they are judged at block time, which the
 * operator cannot move.
 *
 * Only values that must survive a restart stay on the wall clock, because a
 * monotonic reading means nothing to the next process.
 * @returns {number} Milliseconds since an arbitrary fixed origin.
 */
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/**
 * A finite number, or null.
 *
 * Everything the window is computed from comes off a stored document, and a
 * value that is not a finite number poisons every comparison downstream: NaN is
 * neither `< settleMs` nor `>= settleMs`, so a gate written the obvious way
 * around falls through to draining on it. Rejected at the read instead, where
 * the alternative is "we have no record", which starts the window rather than
 * ending it.
 * @param {*} value The stored value.
 * @returns {number|null} The number, or null.
 */
function numberOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

/**
 * The apps installed on this node, or null when that cannot be established.
 *
 * The null is load-bearing. Setting the DOS on a node believed empty that is not
 * makes nodeStatusMonitor delete every app it holds - the exact outcome a
 * staging exists to avoid - so "could not read" must never arrive here as an
 * empty list.
 * @param {Function} installedAppsFn Injected app lister.
 * @returns {Promise<string[]|null>}
 */
async function listInstalledApps(installedAppsFn) {
  try {
    const response = await installedAppsFn();
    if (!response || response.status !== 'success' || !Array.isArray(response.data)) return null;
    return response.data.map((app) => app.name);
  } catch (error) {
    log.warn(`evacuationStaging - could not list installed apps: ${error.message}`);
    return null;
  }
}

/**
 * The turn a block time falls in.
 * @param {number} timeMs Block time, epoch ms.
 * @returns {number}
 */
function turnOf(timeMs) {
  return handbackTurns.turnOf(timeMs, TURN_MS);
}

class EvacuationStaging {
  /**
   * @param {object} options
   * @param {string} options.name Names the staging in logs.
   * @param {string} options.markerKey The `_id` of its settling record in
   *   the node startup tracker.
   * @param {string} options.sinceField The record's field holding when the
   *   verdict was first seen, kept for the operator reading the record.
   * @param {string} options.dosOwner A nodeDosState.StickyDosOwner.
   * @param {string} options.holdOwner A fluxNetworkHelper.PlacementHoldOwner.
   * @param {string} options.holdReason What the placement hold says.
   * @param {string} options.dosMessage What the DOS says.
   * @param {string} options.stagingEvent The bus event its stage is published as.
   * @param {number} options.settleMs How long the verdict must be watched
   *   holding before the first app is handed back.
   * @param {number} options.checkIntervalMs How often the verdict is
   *   confirmed; a confirmation credits at most this much of the window.
   * @param {number} options.evacuationIntervalMs Minimum gap between departures.
   */
  constructor(options) {
    this.name = options.name;
    this.markerKey = options.markerKey;
    this.sinceField = options.sinceField;
    this.dosOwner = options.dosOwner;
    this.holdOwner = options.holdOwner;
    this.holdReason = options.holdReason;
    this.dosMessage = options.dosMessage;
    this.stagingEvent = options.stagingEvent;
    this.settleMs = options.settleMs;
    this.checkIntervalMs = options.checkIntervalMs;
    // The window counts time this node OBSERVED the verdict, not time that
    // passed. A tick that cannot decide returns without touching state, so
    // measuring from the first verdict alone would let two evaluations a window
    // apart satisfy a window meant to prove the verdict held throughout.
    // Silence is not agreement.
    //
    // Each confirming tick credits the time since the last one, capped at a
    // single check interval so a long-ish gap cannot buy more than a tick's
    // worth, and credited as nothing at all once the gap is long enough that
    // this node plainly stopped watching. Derived from the check cadence, so it
    // holds the same proportion at any scale the harness compresses it to.
    this.maxConfirmationGapMs = options.checkIntervalMs * 2;
    this.evacuationIntervalMs = options.evacuationIntervalMs;
    this.reset();
    stagings.add(this);
  }

  /**
   * Back to a node nothing is enforced against.
   */
  reset() {
    // A per-tick permission for the give-up pass: any tick that cannot read
    // something turns it off, because a node that cannot establish its own
    // state must not hand an app back.
    this.evacuating = false;
    // What /flux/info reports, and DELIBERATELY not derived from `evacuating`,
    // which is a permission and not a description of how far through the
    // staging the node is. The window is what progresses: `observedWindowMs`
    // only grows while the verdict holds - a tick that cannot decide leaves it
    // alone - and both are cleared together the moment the node stops being
    // enforced, the one transition that really is a reversal.
    this.enforcing = false;
    this.observedWindowMs = 0;
    // Paces departures on the MONOTONIC clock, and is PERSISTED in the settle
    // record rather than held for the process lifetime: a counter a restart
    // resets makes restarting the way to go faster. `null` is "no departure
    // recorded", named rather than encoded in an origin, because 0 on the
    // monotonic clock is the start of THIS process.
    this.lastEvacuationAt = null;
    // A clear of the settle record that failed: the record still holds the
    // window a verdict that has since flipped accumulated, and nothing may
    // count it.
    this.settleMarkerUncleared = false;
    // A departure whose time could not be written to the record, written again
    // on each tick until it is: the next process reopens the gate early
    // without it.
    this.unpersistedEvacuationAt = null;
    this.publishedStaging = null;
  }

  /**
   * The settling record as stored, or null when there is none. Rejects when it
   * cannot be read.
   *
   * Persisted rather than held in memory: a counter of consecutive evaluations
   * in memory is reset by restarting FluxOS, which would make restarting on a
   * timer a way to postpone the drain indefinitely.
   * @returns {Promise<object|null>}
   */
  async getSettleMarker() {
    const db = dbHelper.databaseConnection();
    if (!db) throw new Error('no database connection');
    const database = db.db(config.database.local.database);
    const marker = await dbHelper.findOneInDatabase(database, startupCollection, { _id: this.markerKey });
    return marker || null;
  }

  /**
   * How much of the gap since the last confirmation counts towards the window.
   *
   * Nothing once the gap is long enough that this node plainly stopped
   * watching, which stops a day of silence reading as a day of agreement.
   * Otherwise the gap itself, capped at one check interval.
   * @param {number} gapMs Time since the last confirmation.
   * @returns {number} Milliseconds to credit.
   */
  creditForGap(gapMs) {
    if (gapMs > this.maxConfirmationGapMs) return 0;
    return Math.min(gapMs, this.checkIntervalMs);
  }

  /**
   * Record that this tick confirmed the verdict, and return the observed time
   * the verdict has now held for.
   *
   * Keyed on the VERDICT, not on the address: a node can change address, and
   * restarting the clock on an address change would make changing it the way to
   * postpone enforcement.
   * @param {number} now Epoch ms.
   * @returns {Promise<number|null>} Observed milliseconds, or null when the
   *   record cannot be read or written. A record that cannot be read is not
   *   written.
   */
  async noteVerdictConfirmed(now) {
    let marker;
    try {
      marker = await this.getSettleMarker();
    } catch (error) {
      log.warn(`${this.name} - could not read settle marker: ${error.message}`);
      return null;
    }
    // A record with no observed total starts accumulating from here rather than
    // being credited for time nobody can vouch for.
    const previousConfirmedAt = numberOrNull(marker && marker.lastConfirmedAt);
    const observedMs = numberOrNull(marker && marker.observedMs) ?? 0;
    // CONVERTED, not read. The record holds wall-clock ms and the gate runs on
    // the monotonic clock, so what survives a restart is how long AGO the last
    // departure was. A record stamped in the future - the clock moved back
    // between processes - is floored at no elapsed time, the same answer as a
    // departure that just happened.
    const persistedEvacuation = numberOrNull(marker && marker.lastEvacuationAt);
    if (persistedEvacuation) {
      const restored = monotonicMs() - Math.max(0, now - persistedEvacuation);
      if (this.lastEvacuationAt === null || restored > this.lastEvacuationAt) {
        this.lastEvacuationAt = restored;
      }
    }
    const credited = previousConfirmedAt ? this.creditForGap(now - previousConfirmedAt) : 0;
    const totalObservedMs = observedMs + credited;

    try {
      const db = dbHelper.databaseConnection();
      if (!db) return null;
      const database = db.db(config.database.local.database);
      await dbHelper.findOneAndUpdateInDatabase(
        database,
        startupCollection,
        { _id: this.markerKey },
        {
          $set: {
            // For the operator reading the record, not for the gate: when the
            // verdict was FIRST seen, which is not what the window measures.
            [this.sinceField]: (marker && marker[this.sinceField]) || now,
            lastConfirmedAt: now,
            observedMs: totalObservedMs,
          },
        },
        { upsert: true },
      );
      if (!marker) log.info(`${this.name} - settling window started`);
      return totalObservedMs;
    } catch (error) {
      log.warn(`${this.name} - could not write settle marker: ${error.message}`);
      return null;
    }
  }

  /**
   * Clear the settling window. Only a verdict flip does this. A clear that
   * fails is remembered, and the window is not counted again until a clear
   * succeeds.
   * @returns {Promise<boolean>} Whether the record is cleared.
   */
  async clearSettleMarker() {
    try {
      const db = dbHelper.databaseConnection();
      if (!db) throw new Error('no database connection');
      const database = db.db(config.database.local.database);
      await dbHelper.findOneAndDeleteInDatabase(database, startupCollection, { _id: this.markerKey }, {});
      this.settleMarkerUncleared = false;
      this.unpersistedEvacuationAt = null;
      return true;
    } catch (error) {
      this.settleMarkerUncleared = true;
      log.warn(`${this.name} - could not clear settle marker: ${error.message}`);
      return false;
    }
  }

  /**
   * Record when this node last handed an app back.
   * @param {number} now Epoch ms.
   * @returns {Promise<void>}
   */
  async persistLastEvacuationAt(now) {
    try {
      const db = dbHelper.databaseConnection();
      if (!db) throw new Error('no database connection');
      const database = db.db(config.database.local.database);
      await dbHelper.findOneAndUpdateInDatabase(
        database,
        startupCollection,
        { _id: this.markerKey },
        // never backwards: a retried older time does not replace a newer one
        { $max: { lastEvacuationAt: now } },
        { upsert: true },
      );
      if (this.unpersistedEvacuationAt === now) this.unpersistedEvacuationAt = null;
    } catch (error) {
      this.unpersistedEvacuationAt = Math.max(this.unpersistedEvacuationAt ?? 0, now);
      log.warn(`${this.name} - could not record the departure time, written again on the next tick: ${error.message}`);
    }
  }

  /**
   * True while this staging's own verdict holds the node out of service.
   * @returns {boolean}
   */
  isDosActive() {
    return nodeDosState.isStickyDosHeldBy(this.dosOwner);
  }

  /**
   * How far this node is through this staging, for /flux/info.
   *
   *   null       nothing is being enforced
   *   HOLD       enforced: it takes no NEW apps, and nothing has been deleted
   *   EVACUATE   the settling window is served and it is handing apps back
   *
   * The DOS itself is reported beside this as `dos`, so the stages read
   * together: HOLD with no DOS, EVACUATE with no DOS, then EVACUATE with one. A
   * node EMPTY FROM THE START reports HOLD with a DOS, having skipped the window
   * it had no data to need.
   * @returns {('HOLD'|'EVACUATE'|null)}
   */
  getDosStaging() {
    if (!this.enforcing) return null;
    return this.observedWindowMs >= this.settleMs ? 'EVACUATE' : 'HOLD';
  }

  /**
   * Publish the stage when it has changed since it was last published.
   */
  publishStaging() {
    const staging = this.getDosStaging();
    if (staging === this.publishedStaging) return;
    this.publishedStaging = staging;
    fluxEventBus.publish(this.stagingEvent, { staging });
  }

  /**
   * Whether this staging lets the node shed an app now.
   * @returns {boolean}
   */
  isEvacuating() {
    return this.evacuating;
  }

  /**
   * The departure-interval half of the pacing.
   * @param {number} now Monotonic ms.
   * @returns {{ok: boolean, code: string, reason: string}|null} The refusal, or
   *   null when the interval has passed.
   */
  departureRefusal(now) {
    if (!this.evacuating) return { ok: false, code: 'NOT_EVACUATING', reason: 'node is not evacuating' };
    if (this.lastEvacuationAt !== null && now - this.lastEvacuationAt < this.evacuationIntervalMs) {
      const wait = Math.round((this.evacuationIntervalMs - (now - this.lastEvacuationAt)) / 60000);
      return { ok: false, code: 'DEPARTURE_INTERVAL', reason: `next departure in ${wait}m` };
    }
    return null;
  }

  /**
   * May this node give up this particular app right now, by this staging?
   *
   * The pacing half of the decision; the give-up pass asks appEvacuationSafety
   * separately, and both must agree.
   * @param {Array<{collateral: string, key: string, expireAt: Date}>} holders The
   *   app's holders by their signed announcements (registryManager.signedHoldersOf).
   * @param {{collateral: string, key: string}} own This node's collateral and signing key.
   * @param {number} minInstances How many instances this app is meant to have.
   * @param {{timeMs: number, previousTimeMs: number}} pass The give-up pass
   *   asking: its due block's time, and the time of the due block of the pass
   *   before it.
   * @param {number} [now] Monotonic ms, injectable for tests.
   * @returns {{ok: boolean, code: string, reason: string}}
   */
  mayEvacuateApp(holders, own, minInstances, pass, now = monotonicMs()) {
    return this.departureRefusal(now) ?? handbackTurns.mayHandBack(holders, own, minInstances, pass, TURN_MS);
  }

  /**
   * Record that an app has gone, so the interval before the next one starts.
   * @param {string} appName Global app name.
   * @param {number} [now] Monotonic ms, injectable for tests.
   */
  noteEvacuated(appName, now = monotonicMs()) {
    this.lastEvacuationAt = now;
    // Written through to the record, so a restart does not re-open the gate.
    // The WALL clock is what gets written: the next process cannot read this
    // one's monotonic origin.
    this.persistLastEvacuationAt(Date.now()).catch(() => {});
    log.info(`${this.name} - ${appName} handed back; next departure no sooner than ${this.evacuationIntervalMs / 3600000}h`);
  }

  /**
   * The verdict no longer holds: lift the hold and this staging's DOS, and
   * clear the window. Every other owner's hold and DOS stand.
   * @param {string} reason Logged context for the release.
   * @returns {Promise<void>}
   */
  async release(reason) {
    fluxNetworkHelper.clearPlacementHold(this.holdOwner);
    if (this.isDosActive()) {
      log.info(`${this.name} - clearing sticky DOS (${reason})`);
      nodeDosState.clearStickyDos(this.dosOwner);
    }
    await this.clearSettleMarker();
    this.evacuating = false;
    this.enforcing = false;
    this.observedWindowMs = 0;
  }

  /**
   * A tick that could not decide. It stops the DRAIN but leaves the placement
   * hold and the window as they are: holding placement costs the node nothing
   * it already has, while handing back an app with no current verdict is not
   * safe.
   */
  pause() {
    this.evacuating = false;
  }

  /**
   * The verdict holds: hold placement now, count the window, and once it is
   * served let the give-up pass hand apps back; DOS the node once it is empty.
   * @param {Function} installedAppsFn Lists apps installed on this node.
   * @returns {Promise<boolean>} True when the tick reached a decision, false
   *   when an input was unavailable and the caller should retry sooner.
   */
  async enforce(installedAppsFn) {
    // Costs the node nothing it already holds, so it needs no settling period.
    fluxNetworkHelper.setPlacementHold(this.holdOwner, this.holdReason);
    // Set with the hold and cleared with it: the hold is the first thing that
    // happens to an enforced node.
    this.enforcing = true;

    if (!nodeReady) {
      this.evacuating = false;
      log.info(`${this.name} - node not ready yet, holding placement only this tick`);
      return false;
    }

    const installed = await listInstalledApps(installedAppsFn);
    if (installed === null) {
      this.evacuating = false;
      log.info(`${this.name} - installed app list unavailable, holding placement only this tick`);
      return false;
    }

    if (!installed.length) {
      // The placement hold stops the spawner taking anything new, but not an
      // install or redeploy already running, which holds its app while its
      // database record may not exist for listInstalledApps to see. An empty
      // node with an app arriving is undecided, not empty.
      if (operationRegistry.listArriving().length) {
        log.info(`${this.name} - an app is arriving, not treating this node as empty yet`);
        return false;
      }
      if (!this.isDosActive()) nodeDosState.setStickyDos(this.dosOwner, this.dosMessage);
      return true;
    }

    if (this.settleMarkerUncleared && !await this.clearSettleMarker()) {
      this.evacuating = false;
      log.info(`${this.name} - the settle marker of an earlier verdict is not yet cleared, evacuation stays off`);
      return false;
    }
    if (this.unpersistedEvacuationAt !== null) await this.persistLastEvacuationAt(this.unpersistedEvacuationAt);

    const observedMs = await this.noteVerdictConfirmed(Date.now());
    if (observedMs === null) {
      this.evacuating = false;
      log.info(`${this.name} - settle marker unavailable, evacuation stays off`);
      return false;
    }
    this.observedWindowMs = observedMs;
    // Negated rather than written as `<`, so a value that is not a number
    // refuses rather than reading as elapsed. It is reachable without malformed
    // data: the clock is Date.now(), and a node whose clock is behind when the
    // record is written and is then corrected FORWARD reads the whole window as
    // served. A backwards step fails safe.
    if (!(observedMs >= this.settleMs)) {
      this.evacuating = false;
      // Hours of the verdict actually WATCHED, so a node whose checks keep
      // coming back inconclusive sees this figure stall rather than count down.
      const remaining = Math.round((this.settleMs - observedMs) / (60 * 60 * 1000));
      log.info(`${this.name} - held, evacuation begins after about ${remaining}h more of confirmed verdict (${installed.length} app(s) installed)`);
      return true;
    }

    // The give-up-an-app pass reads this and does the removing; it asks
    // mayEvacuateApp for the pacing and appEvacuationSafety for the safety.
    if (!this.evacuating) log.warn(`${this.name} - evacuation begins, ${installed.length} app(s) to hand back`);
    this.evacuating = true;
    return true;
  }

  /**
   * Forget this process's state, as a stopped service does.
   */
  stop() {
    this.evacuating = false;
    this.enforcing = false;
    this.observedWindowMs = 0;
  }
}

/**
 * The stagings letting the node shed an app now.
 * @returns {EvacuationStaging[]}
 */
function evacuatingStagings() {
  return [...stagings].filter((staging) => staging.isEvacuating());
}

/**
 * Whether any staging lets this node shed the apps it holds.
 * @returns {boolean}
 */
function isEvacuating() {
  return evacuatingStagings().length > 0;
}

/**
 * May this node give up this particular app right now? Every staging that is
 * evacuating must have served its departure interval: a node unfit for two
 * reasons leaves at one pace.
 * @param {Array<{collateral: string, key: string, expireAt: Date}>} holders As
 *   EvacuationStaging#mayEvacuateApp takes them.
 * @param {{collateral: string, key: string}} own This node's collateral and signing key.
 * @param {number} minInstances How many instances this app is meant to have.
 * @param {{timeMs: number, previousTimeMs: number}} pass The give-up pass asking.
 * @param {number} [now] Monotonic ms, injectable for tests.
 * @returns {{ok: boolean, code: string, reason: string}}
 */
function mayEvacuateApp(holders, own, minInstances, pass, now = monotonicMs()) {
  const evacuating = evacuatingStagings();
  if (!evacuating.length) return { ok: false, code: 'NOT_EVACUATING', reason: 'node is not evacuating' };
  const refusal = evacuating.map((staging) => staging.departureRefusal(now)).find(Boolean);
  return refusal ?? handbackTurns.mayHandBack(holders, own, minInstances, pass, TURN_MS);
}

/**
 * Record that an app has gone, on every staging that is evacuating.
 * @param {string} appName Global app name.
 * @param {number} [now] Monotonic ms, injectable for tests.
 */
function noteEvacuated(appName, now = monotonicMs()) {
  evacuatingStagings().forEach((staging) => staging.noteEvacuated(appName, now));
}

/**
 * The furthest stage any staging has reached, for /flux/info.
 * @returns {('HOLD'|'EVACUATE'|null)}
 */
function getDosStaging() {
  const reached = [...stagings].map((staging) => staging.getDosStaging());
  if (reached.includes('EVACUATE')) return 'EVACUATE';
  if (reached.includes('HOLD')) return 'HOLD';
  return null;
}

module.exports = {
  EvacuationStaging,
  TURN_MS,
  getDosStaging,
  isEvacuating,
  listInstalledApps,
  mayEvacuateApp,
  monotonicMs,
  noteEvacuated,
  ownedTurnSince: handbackTurns.ownedTurnSince,
  ownsTurn: handbackTurns.ownsTurn,
  turnOf,
  // Test seam for the readiness gate, which is otherwise only moved by events.
  setNodeReadyForTests: (value) => { nodeReady = value; },
};
