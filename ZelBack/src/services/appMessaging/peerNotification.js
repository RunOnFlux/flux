const os = require('os');
const config = require('config');
const dbHelper = require('../dbHelper');
const nodeConfirmationService = require('../nodeConfirmationService');
const networkStateService = require('../networkStateService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const geolocationService = require('../geolocationService');
const fluxCommunicationMessagesSender = require('../fluxCommunicationMessagesSender');
const messageStore = require('./messageStore');
const log = require('../../lib/log');
const globalState = require('../utils/globalState');
const appQueryService = require('../appQuery/appQueryService');
const appReconciler = require('../appMonitoring/appReconciler');
const appUninstaller = require('../appLifecycle/appUninstaller');
const ownLocationLapse = require('../appLifecycle/ownLocationLapse');

const fluxEventBus = require('../utils/fluxEventBus');
const { nodeSigner } = require('../utils/nodeSigner');
const { isAppRunningEntry } = require('../utils/broadcastShape');
const { instructionReport } = require('../appInstructions/instructionReport');
const appPlacements = require('../appManagement/appPlacements');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const { ANNOUNCE_INTERVAL_MS } = require('../utils/appConstants');

const globalAppsLocations = config.database.appsglobal.collections.appsLocations;

let broadcastTimer = null;
let broadcastInProgress = false;
let rebroadcastNeeded = false;
let overrunning = false;

// Whether this node announces at all, and the only thing that decides whether a
// cycle arms the next one. A cycle ends by scheduling its successor, so a stop
// that clears the pending timer alone is undone a moment later by the work it
// was trying to end - the announcement loop outlives every stop taken while it
// is running.
//
// Ours rather than an abort signal's: FluxController's `aborted` is reset the
// moment its lock frees, so which of the two resumes first decides whether the
// loop survives its own abort. Nothing resets this.
let broadcasting = false;

// Held from a cycle's snapshot to its broadcast. A removal waits on it, so its
// message goes out after an announcement that took its list before the removal,
// which is why it lives in globalState.
const cycleLock = globalState.announceCycle;
// Settles when the cycle in flight, if any, has finished, so a stop can wait for
// it rather than returning while it is still running. A teardown that returns
// before the thing is torn down is the same lie as a stop that does not stop.
let cycleFinished = Promise.resolve();

/**
 * Schedule the next announcement so that the PERIOD is fixed, rather than the
 * gap between one cycle ending and the next beginning.
 *
 * The cycle's own duration is subtracted, so the work does not sit inside the
 * thing it is timed against: a timer recreated after the cycle makes the real
 * period `interval + however long the cycle took`, and a node announcing every
 * 70s while its configuration says 30 keeps a row alive that expires at 63.
 *
 * Measured monotonically. A wall clock can step backwards over an NTP
 * correction, and a negative elapsed would push the next announcement away by
 * the size of the step.
 *
 * @param {bigint} startedAt process.hrtime.bigint() taken when the cycle began
 */
function scheduleNextBroadcast(startedAt) {
  if (broadcastTimer) clearTimeout(broadcastTimer);
  // Asked here rather than at the caller, because every path that ends a cycle
  // arrives here and a stop must be honoured by all of them.
  if (!broadcasting) {
    broadcastTimer = null;
    return;
  }

  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  // Said once on the transition and once when it clears, never per cycle. A
  // node whose cycle no longer fits its interval announces itself less often
  // than the row it keeps alive, and its presence on the network decays with
  // nothing anywhere saying so.
  if (elapsedMs > ANNOUNCE_INTERVAL_MS) {
    if (!overrunning) {
      overrunning = true;
      log.warn(`peerNotification - a broadcast cycle took ${Math.round(elapsedMs)}ms against a ${ANNOUNCE_INTERVAL_MS}ms interval; this node is announcing itself less often than the location row it refreshes`);
    }
  } else if (overrunning) {
    overrunning = false;
    log.info('peerNotification - broadcast cycles fit inside their interval again');
  }

  // Clamped at zero rather than scheduled into the past. A cycle that outran
  // its interval runs again immediately, which is the most the node can do.
  broadcastTimer = setTimeout(() => {
    checkAndNotifyPeersOfRunningApps();
  }, Math.max(0, ANNOUNCE_INTERVAL_MS - elapsedMs));
}

/**
 * Start announcing, and keep announcing.
 *
 * Idempotent: a second call while the loop is running is not a second loop.
 *
 * @returns {void}
 */
function startBroadcasting() {
  if (broadcasting) return;
  broadcasting = true;
  checkAndNotifyPeersOfRunningApps();
}

/**
 * Announce this node's apps now rather than at the next cycle, where it announces at
 * all. A node that withdrew its announcements (announcementWithdrawal) renews them so
 * once it runs its apps again: its records were shortened to the absence grace, and the
 * next cycle can come after they lapse.
 * @param {string} reason For the log.
 * @returns {void}
 */
function announceNow(reason) {
  if (!broadcasting) return;
  log.info(`peerNotification - ${reason}, broadcasting now`);
  checkAndNotifyPeersOfRunningApps();
}

/**
 * Stop announcing, and return once the cycle in flight has finished.
 *
 * @returns {Promise<void>}
 */
async function stopBroadcasting() {
  broadcasting = false;
  if (broadcastTimer) {
    clearTimeout(broadcastTimer);
    broadcastTimer = null;
  }
  // The queued repeat goes with the stop. Left set, it is a cycle the next
  // start would run before the one it schedules for itself.
  rebroadcastNeeded = false;
  await cycleFinished;
}

// How many of its own list updates a node that moved waits, once it can send again,
// before it announces. It can send again once its own list holds it at its new
// address, and its peers refuse an announcement at an address their lists do not
// hold yet: each list updates on a block, not within 25 s of the last update, so one
// more update of this node's spans a peer's. A peer that has fallen further behind
// keeps the rows the move carried and hears the next timed announcement.
const LIST_UPDATES_AFTER_MOVE = 1;

// A move of this node's own has not been announced at its new address.
let moveUnannounced = false;
// This node's list updates still to come before it announces that move.
let listUpdatesDue = 0;

function onListUpdated() {
  if (!listUpdatesDue) return;
  listUpdatesDue -= 1;
  if (listUpdatesDue) return;
  log.info('peerNotification - peers have had time to list this node where it moved, broadcasting');
  checkAndNotifyPeersOfRunningApps();
}

function initialize() {
  fluxNetworkHelper.addressSettled.onChange((settled) => {
    if (!settled) moveUnannounced = true;
  });
  networkStateService.onUpdated(onListUpdated);
  nodeConfirmationService.heard.onChange((capable) => {
    listUpdatesDue = 0;
    if (!capable || !broadcasting) return;
    if (moveUnannounced) {
      listUpdatesDue = LIST_UPDATES_AFTER_MOVE;
      return;
    }
    log.info('peerNotification - Message capability regained, triggering immediate broadcast');
    checkAndNotifyPeersOfRunningApps();
  });
}

async function checkAndNotifyPeersOfRunningApps() {
  if (broadcastInProgress) {
    rebroadcastNeeded = true;
    log.info('Broadcast cycle already in progress, will rebroadcast when complete');
    return;
  }
  broadcastInProgress = true;
  let finishCycle;
  cycleFinished = new Promise((resolve) => { finishCycle = resolve; });
  // Taken before any work, so the schedule below subtracts the WHOLE cycle -
  // including the paths that give up early, which cost time too.
  const startedAt = process.hrtime.bigint();
  let locked = false;
  try {
    // Observation only. The lock taken below is what a caller waiting on a cycle
    // in flight actually waits for.
    fluxEventBus.publish('app:announcing', {});
    // A node that cannot be heard announces nothing and renews no record of its apps,
    // which then lapse with the network's copies (ownLocationLapse).
    if (!nodeConfirmationService.canSendMessages()) {
      log.info('checkAndNotifyPeersOfRunningApps - Node cannot send messages, skipping broadcast');
      fluxEventBus.publish('app:announcementUnheard', {});
      return;
    }

    // The snapshot waits for boot to decide the installed apps, and no longer: an
    // app boot keeps is named before it starts, inside the window its location
    // record has left, and an app boot removes is held as departing by then.
    await globalState.waitForBootAppsDecided();
    // It names apps from the app database only once that is current: one not synced
    // since the local database last answered could name an app the network has
    // since removed, and renew its record.
    await globalState.appDatabase.wait();
    // Every app installed at start has a record before the first snapshot reads them.
    await appPlacements.waitForBackfill();

    await fluxNetworkHelper.waitForLocalSocketAddress();
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.APPS_BEFORE_ANNOUNCEMENT_CYCLE);

    // A cycle is in flight from the snapshot to the broadcast, and a removal waits
    // for it so the two go out in the order they happened. The waits above are
    // outside it, so a node waiting for its address holds up no removal.
    await cycleLock.enable();
    locked = true;

    // Stamped where the snapshot is taken, not where the message is built: every
    // consumer reads broadcastedAt as the time these apps were installed here, and
    // a stamp taken after the per-app reads below would out-rank a removal that
    // happened while they ran. The address is read with it: a move of this node's
    // own switches its address inside the cycle lock, so the two are on the same
    // side of it, and the move carries every row reported before it.
    const snapshotAt = Date.now();
    const localSocketAddr = fluxNetworkHelper.getKnownLocalSocketAddress();
    const installedAppsRes = await appQueryService.installedApps();
    if (installedAppsRes.status !== 'success') {
      throw new Error('Failed to get installed Apps');
    }
    const appsInstalled = installedAppsRes.data;

    // Removals this node could not announce when it made them, sent from where it
    // is now. After a move, not before its peers have had time to list it there,
    // or they refuse them.
    if (!listUpdatesDue) {
      await appUninstaller.announceKeptRemovals(new Set(appsInstalled.map((application) => application.name)), localSocketAddr)
        .catch((error) => log.error(`checkAndNotifyPeersOfRunningApps - kept removals not announced: ${error.message}`));
    }

    // hourly resync trigger: let the reconciler bring any drifted containers
    // (crashed, orphaned, missed events) back to their desired state - a local
    // health concern, and not what this message reports
    appReconciler.enqueueAll('hourly').catch((err) => log.error(`peerNotification - reconcile sweep failed: ${err.message}`));

    // Every app installed here, whatever its containers are doing. The message
    // says "this node holds this app", which is what the spawner counts against
    // an app's instance target - a container that is down is recovered here, not
    // relocated, and whether it serves is settled by the load balancer's own
    // health check. Deriving this from run-state instead made a component that
    // could never start silence the node, so the app never reached its target
    // and was placed again, without end.
    //
    // Read straight from the installed set: an app's name and hash sit outside
    // the enterprise envelope, so a spec that cannot be decrypted still states
    // its claim, and one unreadable app cannot cost this node its presence.
    // An app whose removal this node has broadcast is excluded: it is still
    // installed until the removal finishes, and naming it here would re-create the
    // location row the removal just cleared. So is an app boot has not yet
    // confirmed this node still holds: naming it would renew a location record that
    // may have expired, and the boot check would then read it as valid.
    const applicationsToBroadcast = appsInstalled.filter(
      (application) => !globalState.departingApps.has(application.name)
        && !globalState.unconfirmedApps.has(application.name),
    );
    fluxEventBus.publish('app:snapshot', {
      named: applicationsToBroadcast.map((application) => application.name),
      departing: appsInstalled.filter((application) => globalState.departingApps.has(application.name)).map((application) => application.name),
      unconfirmed: appsInstalled.filter((application) => globalState.unconfirmedApps.has(application.name)).map((application) => application.name),
    });
    // An installed app whose entry is not well formed (broadcastShape) is left out
    // and logged: every node refuses a message naming one, which would cost this
    // node every other app it holds.
    // An app whose update is switching is announced at the version it held before, until its
    // containers have started on the new one: another holder waits for that announcement before
    // it goes down itself. Not read, nothing is announced this cycle.
    let switching;
    try {
      switching = await appsRuntimeState.switchesInProgress();
    } catch (error) {
      log.error(`checkAndNotifyPeersOfRunningApps - the updates switching here could not be read, nothing announced: ${error.message}`);
      return;
    }
    const refused = [];
    const apps = [];
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);
    try {
      // When this node took each app comes from its own record of that, never from
      // the network's copy of its location rows: those lapse in normal running
      // while the app goes on running here. An app with no record is announced
      // from its row, and from now without one.
      const placements = await appPlacements.placementsOf(applicationsToBroadcast.map((application) => application.name));
      const unrecorded = [];
      // eslint-disable-next-line no-restricted-syntax
      for (const application of applicationsToBroadcast) {
        let runningOnMyNodeSince = placements.get(application.name);
        if (!runningOnMyNodeSince) {
          unrecorded.push(application.name);
          const queryFind = { name: application.name, ip: localSocketAddr };
          const projection = { _id: 0, runningSince: 1 };
          // eslint-disable-next-line no-await-in-loop
          const result = await dbHelper.findOneInDatabase(database, globalAppsLocations, queryFind, projection);
          runningOnMyNodeSince = result?.runningSince ?? new Date();
        }
        // eslint-disable-next-line no-await-in-loop
        const reported = await instructionReport(application.name).catch((error) => {
          log.warn(`checkAndNotifyPeersOfRunningApps - ${application.name} is announced without its instruction report: ${error.message}`);
          return {};
        });
        const entry = {
          name: application.name,
          hash: switching.get(application.name) ?? application.hash,
          runningSince: new Date(runningOnMyNodeSince).toISOString(),
          ...reported,
        };
        if (isAppRunningEntry(entry)) apps.push(entry);
        else refused.push(application);
      }
      if (refused.length) {
        log.warn(`checkAndNotifyPeersOfRunningApps - installed apps without a name and hash are not announced: ${refused.map((application) => application?.name).join(', ')}`);
      }
      if (unrecorded.length) {
        log.warn(`checkAndNotifyPeersOfRunningApps - no placement record for ${unrecorded.join(', ')}; announced from the location table`);
      }
      // An empty snapshot is NEVER broadcast: the receive side treats an empty
      // v2 message as "delete every appsLocations row for this IP" - and we
      // store our own message first, so it would erase our own presence. Every
      // legitimate correction has a targeted mechanism instead (fluxappremoved
      // on uninstall, sigterm/TTL row expiry for wiped or dead nodes).
      if (apps.length === 0) {
        return;
      }
      const appRunningMessage = {
        type: 'fluxapprunning',
        version: 2,
        apps,
        ip: localSocketAddr,
        broadcastedAt: snapshotAt,
        osUptime: os.uptime(),
        staticIp: geolocationService.isStaticIP(),
      };
      // The announcement is one fact, recorded twice - the location table, and
      // the event log that peers sync from - and sent once. A node that cannot
      // sign as itself sends nothing a peer would accept, so it records nothing
      // either: its own view of where it runs stays the network's view. Asked
      // before the first write, for that reason.
      const signer = await nodeSigner();
      if (!signer) {
        log.warn('checkAndNotifyPeersOfRunningApps - this node cannot sign as itself; its running apps are not announced');
        return;
      }
      // Every peer applies the same rule to the message as this store does, so a
      // message this node will not store is one no peer stores either.
      const ownStore = await messageStore.storeAppRunningMessage(appRunningMessage);
      if (ownStore instanceof Error) {
        log.error(`checkAndNotifyPeersOfRunningApps - this node refuses its own announcement, not broadcast: ${ownStore.message}`);
        fluxEventBus.publish('app:announcementRefused', { reason: ownStore.message });
        return;
      }
      // Recorded before it is sent: a peer that links while it is being sent is
      // answered from this record by the state sync its link starts.
      const signed = await fluxCommunicationMessagesSender.signBroadcast(appRunningMessage);
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, { signedBroadcast: signed?.message ?? null });
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.APPS_BEFORE_ANNOUNCEMENT_SENT);
      if (signed) {
        await fluxCommunicationMessagesSender.sendToAll(signed.serialised);
        // The network's records of these apps now lapse with this announcement.
        ownLocationLapse.announced(snapshotAt, apps.map((app) => app.name));
      }
      fluxEventBus.publish('app:running', { apps, ip: appRunningMessage.ip, unannounced: refused.map((application) => application?.name ?? null) });
      log.info(`App Running Message broadcasted: ${apps.length} apps`);
      moveUnannounced = false;
      listUpdatesDue = 0;
    } catch (err) {
      log.error(err);
    }
    const { runningAppsCache } = globalState;
    runningAppsCache.clear();
    apps.forEach((app) => {
      runningAppsCache.add(app.name);
    });
    log.info(`Running Apps cache updated with ${runningAppsCache.size} apps`);
    log.info('Running Apps broadcasted');
  } catch (error) {
    log.error(error);
  } finally {
    broadcastInProgress = false;
    if (locked) cycleLock.disable();
    finishCycle();
    if (rebroadcastNeeded) {
      rebroadcastNeeded = false;
      setImmediate(() => checkAndNotifyPeersOfRunningApps());
    } else {
      scheduleNextBroadcast(startedAt);
    }
  }
}

module.exports = {
  initialize,
  checkAndNotifyPeersOfRunningApps,
  startBroadcasting,
  stopBroadcasting,
  announceNow,
};
