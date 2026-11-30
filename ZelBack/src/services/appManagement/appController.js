const config = require('config');
const axios = require('axios');
const serviceHelper = require('../serviceHelper');
// Removed verificationHelper to avoid circular dependency - will use dynamic require where needed
const messageHelper = require('../messageHelper');
const dockerService = require('../dockerService');
const appsRuntimeState = require('./appsRuntimeState');
const appReconciler = require('../appMonitoring/appReconciler');
const primaryRoleChanges = require('../appLifecycle/primaryRoleChanges');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const { extractIp, extractPort } = require('../utils/socketAddressUtils');
const fluxEventBus = require('../utils/fluxEventBus');
const mountParser = require('../utils/mountParser');
const log = require('../../lib/log');
const { Privilege, authOf } = require('../utils/privileges');
const { appNameRegex } = require('../utils/appIdentity');
const operationRegistry = require('../utils/operationRegistry');

const { globalCmdDelayMs } = config.fluxapps;
// Guaranteed a finite non-negative integer, so a missing or malformed config
// value can never spin the retry loop below forever.
const globalCmdBootRetries = (Number.isInteger(config.fluxapps.globalCmdBootRetries)
  && config.fluxapps.globalCmdBootRetries >= 0)
  ? config.fluxapps.globalCmdBootRetries
  : 8;

// A node still reconciling its apps after boot refuses these routes with 15s.
const BOOT_RETRY_AFTER_FALLBACK_S = 15;
// Caps a node's Retry-After so a hostile or absurd value cannot stall delivery.
const BOOT_RETRY_MAX_WAIT_MS = 60 * 1000;

/**
 * Send one global command to one instance, retrying only a boot-gate refusal.
 *
 * A node that has not finished reconciling its apps after boot answers these
 * routes with 503 + Retry-After (see requireBootSettled), which is
 * self-resolving - it settles within its boot window. Retrying that a bounded
 * number of times keeps a global command from being dropped on the first
 * refusal: without it a global appremove aimed at a node mid-restart never
 * lands, the app stays installed and running, and the owner was already told
 * the removal was queried. ONLY a 503 is retried; any other status is the
 * node's real answer and is final, and a node still refusing after the bound is
 * warned about rather than hammered forever.
 *
 * Errors are handled internally, so this never rejects - callers fire it and
 * move on.
 *
 * @param {string} url
 * @param {object} axiosConfig
 */
async function deliverGlobalCommand(url, axiosConfig) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const response = await axios.get(url, axiosConfig);
      log.info(`Successfully sent command to ${url}: ${response.status}`);
      return;
    } catch (error) {
      const status = error.response && error.response.status;
      if (status !== 503) {
        log.error(`Axios request failed for ${url}`, error);
        return;
      }
      if (attempt >= globalCmdBootRetries) {
        log.warn(`Node at ${url} still reconciling apps after boot; command not delivered after ${globalCmdBootRetries} retries`);
        return;
      }
      const headerRetryAfter = Number(error.response.headers && error.response.headers['retry-after']);
      const retryAfterS = headerRetryAfter > 0 ? headerRetryAfter : BOOT_RETRY_AFTER_FALLBACK_S;
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(Math.min(retryAfterS * 1000, BOOT_RETRY_MAX_WAIT_MS));
    }
  }
}

/**
 * Get application locations from the global database
 * @param {string} appname - Application name
 * @returns {Promise<Array>} Application locations
 */
async function appLocation(appname) {
  // eslint-disable-next-line global-require
  const dbHelper = require('../dbHelper');
  // eslint-disable-next-line global-require
  const config = require('config');
  const globalAppsLocations = config.database.appsglobal.collections.appsLocations;

  const dbopen = dbHelper.databaseConnection();
  const database = dbopen.db(config.database.appsglobal.database);
  let query = {};
  if (appname) {
    query = { name: appNameRegex(appname) }; // case insensitive
  }
  const projection = {
    projection: {
      _id: 0,
      name: 1,
      hash: 1,
      ip: 1,
      broadcastedAt: 1,
      expireAt: 1,
      runningSince: 1,
      osUptime: 1,
      staticIp: 1,
    },
  };
  const results = await dbHelper.findInDatabase(database, globalAppsLocations, query, projection);
  return results;
}

/**
 * Run this node's share of a global command. Its errors are logged here: the
 * global command has already been answered.
 *
 * @param {Function} runHere
 * @param {string} appname
 * @param {string} [paramA]
 * @returns {Promise<void>}
 */
async function runGlobalCommandHere(runHere, appname, paramA) {
  try {
    await runHere(appname, paramA);
  } catch (error) {
    log.error(error);
  }
}

/**
 * Execute a global command on an application across the network.
 *
 * Every other instance is sent the command's route over HTTP. This node is
 * never sent a request: a node behind NAT cannot reach its own public address
 * unless its router supports hairpinning, so this node's share runs in process
 * through runHere instead. Without runHere, this node is left out.
 *
 * A grant-authenticated caller's command runs here and is sent to no other node:
 * its grant is signed for this node alone, and its client signs one request for
 * each node it addresses.
 *
 * @param {string} appname - Application name
 * @param {string} command - Command to execute
 * @param {string|import('../sessionGrants/sessionCaller').SessionCaller} zelidauth - `authOf(req)`
 * @param {string} [paramA] - Additional parameter to append to URL
 * @param {Function} [runHere] - This node's share, called as runHere(appname, paramA)
 * @returns {Promise<void>}
 */
async function executeAppGlobalCommand(appname, command, zelidauth, paramA, runHere, { query } = {}) {
  try {
    // get a list of the specific app locations
    const locations = await appLocation(appname);
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    const localIp = extractIp(localSocketAddr);
    const localPort = extractPort(localSocketAddr);
    if (typeof zelidauth !== 'string') {
      const holdsHere = locations.some((instance) => extractIp(instance.ip) === localIp && extractPort(instance.ip) === localPort);
      if (holdsHere && runHere) runGlobalCommandHere(runHere, appname, paramA);
      return;
    }
    // eslint-disable-next-line no-restricted-syntax
    for (const appInstance of locations) {
      const instanceIp = extractIp(appInstance.ip);
      const instancePort = extractPort(appInstance.ip);
      if (localIp === instanceIp && localPort === instancePort) {
        // Fire-and-forget, as the other instances' deliveries are.
        if (runHere) runGlobalCommandHere(runHere, appname, paramA);
      } else {
        const axiosConfig = {
          headers: {
            zelidauth,
          },
        };
        let url = `http://${instanceIp}:${instancePort}/apps/${command}/${appname}`;
        if (paramA) {
          url += `/${paramA}`;
        }
        if (query) url += `?${query}`;
        // Fire-and-forget: each node's delivery, with its own bounded retry of a
        // boot-gate 503, runs on its own while the loop paces the sends.
        deliverGlobalCommand(url, axiosConfig);
      }
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(globalCmdDelayMs);
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * This node's share of a global start, stop or restart: the intent the
 * matching route writes, without holding for the reconciler's pass.
 *
 * @param {string} appname - Application or component name
 * @returns {Promise<object>}
 */
function startHere(appname) {
  return setAppOperatorStopped(appname, false);
}

/**
 * @param {string} appname - Application or component name
 * @returns {Promise<object>}
 */
function stopHere(appname) {
  return setAppOperatorStopped(appname, true);
}

/**
 * @param {string} appname - Application or component name
 * @returns {Promise<object>}
 */
function restartHere(appname) {
  return setAppOperatorStopped(appname, false, { alsoRestart: true });
}

/**
 * The components an operator command addresses, resolved from what the app is
 * actually made of, never from a stored spec's `compose`: an enterprise app keeps
 * its component names inside an encrypted blob, so reading compose yields an empty
 * list and a whole-app command addresses nothing while reporting success.
 * @param {string} appname app or component identifier
 * @returns {Promise<{ids: string[], appName: string, electedIds: string[]}>}
 */
async function operatorTargetIds(appname) {
  const mainAppName = appname.split('_')[1] || appname;
  // eslint-disable-next-line global-require
  const appQueryService = require('../appQuery/appQueryService');
  const installedRes = await appQueryService.installedApps(mainAppName);
  if (!installedRes || installedRes.status !== 'success' || !installedRes.data.length) {
    throw new Error(`Application ${mainAppName} is not installed on this node`);
  }
  const appName = installedRes.data[0].name;
  const ids = await appReconciler.componentIdsOf(installedRes.data);
  // An installed app with nothing to address is not an app that needs nothing
  // done to it - it is one whose parts this node cannot work out: a spec that
  // will not decrypt, falling back to a docker listing that is empty or that
  // failed outright. Acting on the empty list wrote no intent, settled
  // vacuously against nothing, and answered that the command had succeeded.
  // Refused rather than reported, in the operator's terms: what they need to
  // know is that nothing happened.
  if (!ids.length) {
    throw new Error(`Application ${appName} was not changed: this node cannot determine its components`);
  }
  // The components whose start the election decides, read from the spec as the
  // election reads it, so the two agree on which they are.
  const { inPlace: [spec] } = await appQueryService.decryptEnterpriseApps([installedRes.data[0]]);
  const electedIds = mountParser.gComponentIdentifiers(spec);
  if (!appname.includes('_')) return { ids, appName, electedIds };
  // A component is addressed by name, and a name that is not one of this app's
  // components addresses nothing. Taking it verbatim wrote a durable operator
  // lock under a component that does not exist - nothing clears one, and it holds
  // the real component down if one is ever created with that name.
  if (!ids.includes(appname)) {
    throw new Error(`Component ${appname} is not installed on this node`);
  }
  return { ids: [appname], appName: appname, electedIds };
}

/**
 * Whether this node holds the app whose g: components these are: it runs one,
 * is becoming the primary of one, or has asked the reconciler to run one. Read
 * for the app and not the component, because the election decides the app - a
 * component stopped on the node that runs the others was stopped on its primary.
 * @param {string[]} electedIds The app's g: component identifiers.
 * @returns {Promise<boolean>}
 */
async function holdsElectedApp(electedIds) {
  const committed = appReconciler.committedIdentifiers();
  const promoting = primaryRoleChanges.promotingIdentifiers();
  if (electedIds.some((id) => committed.includes(id) || promoting.includes(id))) return true;
  const actual = await Promise.all(electedIds.map((id) => appReconciler.dockerActual(id)));
  return actual.some((each) => each.running === true);
}

/**
 * Runs an owner's start, stop or restart of an app as an operation of the app's
 * manager: an action taken now, refused while another operation holds the app.
 * @param {string} appname Application or component name.
 * @param {function(): Promise<*>} action
 * @returns {Promise<*>} What `action` returns. Rejects with OperationRefusedError
 *   while another operation holds the app.
 */
function asOwnerAction(appname, action) {
  const appName = appname.includes('_') ? appname.split('_')[1] : appname;
  return operationRegistry.submit(appName, 'control', action, { owner: 'owner action' });
}

/**
 * Records the operator's desired run-state for an app (or single component) so
 * the reconciler honours a deliberate stop/kill and resumes on start. Spreads
 * to every component for a whole composed-app command. An owner action:
 * refused while another operation holds the app.
 *
 * @param {string} appname app or component identifier
 * @param {boolean} stopped
 * @param {object} [options]
 * @param {boolean} [options.awaitPass] hold until the reconcile pass has run
 * @param {boolean} [options.force] a stop is a hard kill, not a graceful stop
 * @param {boolean} [options.alsoRestart] raise the restart generation with the lock
 * @returns {Promise<{ids: string[], actuated: boolean, appName: string}>}
 */
function setAppOperatorStopped(appname, stopped, options = {}) {
  return asOwnerAction(appname, () => writeOperatorStopped(appname, stopped, options));
}

async function writeOperatorStopped(appname, stopped, { awaitPass = false, force = false, alsoRestart = false } = {}) {
  const { ids, appName, electedIds } = await operatorTargetIds(appname);
  // Components come up in compose order and go down in the reverse of it, so a
  // dependency outlives what writes to it: the database stops after the server it
  // serves, not before it. awaitPass holds each component's pass open before the
  // next id is touched, so this order is the order the containers move in.
  // Reversed on the mapped ids, which is a fresh array - never on the spec, whose
  // compose array is shared with whatever the caller fetched it from.
  if (stopped) ids.reverse();
  let allActuated = true;
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    // Written through the reconciler's per-key slot rather than straight to the
    // store. A pass reads the lock and acts on that answer once docker has
    // replied, so a write landing in between is not seen: the pass starts a
    // container the operator has just stopped and the next pass stops it again.
    // applyIntent waits out any pass deciding for this id, holds the key while
    // the write lands, and enqueues on release - so the two cannot interleave,
    // and the next pass reads what was just written.
    let awaitsElection = false;
    // eslint-disable-next-line no-await-in-loop
    const actuated = await appReconciler.applyIntent(id, async () => {
      // A start of a component the election decides, while it is locked,
      // leaves the lock for the election to lift: lifted here, the component
      // would be held by nothing until the election next ran, and a standby
      // could take it in between. See appsRuntimeState.requestOperatorStart.
      const elected = electedIds.includes(id);
      awaitsElection = !stopped && elected && await appsRuntimeState.requestOperatorStart(id);
      // Read inside the slot, so no pass moves the container between this read
      // and the lock. A container docker cannot read is not one known to run.
      const lockOptions = stopped && elected
        ? { force, asPrimary: await holdsElectedApp(electedIds) }
        : { force };
      if (!awaitsElection) await appsRuntimeState.setOperatorStopped(id, stopped, lockOptions);
      // A start is the owner accepting the component's data as it is, including
      // a folder a restore left half-replaced. A restart is not: it is what a
      // restore sends every other instance, and it accepts nothing.
      if (!stopped && !alsoRestart && await appsRuntimeState.isRestoreUnfinished(id)) {
        await appsRuntimeState.setRestoreUnfinished(id, false);
      }
      // Raised inside the same slot as the lock, so a pass cannot read one
      // without the other and bounce a container the operator meant to keep down.
      if (alsoRestart) await appsRuntimeState.requestRestart(id);
      // The operator's intent is the one desired-state write in this flow that
      // announced nothing, so nothing could be ordered against it - and the
      // failure it hides is an actuation on the PREVIOUS intent arriving after
      // this one landed. Published from inside the slot: after the write, so it
      // can never claim an intent that did not persist, and before the pass,
      // which is what makes it the ordering point.
      fluxEventBus.publish('app:operatorIntent', {
        // The bare component id the reconciler publishes its own actuations
        // under. An event carrying a different spelling of the same component
        // cannot be ordered against them, which is the only thing it is for.
        identifier: dockerService.getBaseAppName(id), stopped, force, restartRequested: alsoRestart, awaitsElection,
      });
    }, { awaitPass });
    if (!actuated) allActuated = false;
    // A stop retracts the controller's desire as well as taking the lock. The
    // lock only suppresses the reconciler while it is held; a desire left
    // standing is reconciled against the stopped container the moment the lock
    // lifts, restarting a g:/r: component with no election pass and putting it
    // beside whichever peer took over. Retracted, the component sits at "no
    // controller opinion" - take no action - until its decider re-derives
    // intent. Plain apps do not consult the controller, so their
    // resume-on-start is unchanged.
    //
    // The RUN opinion only. A pending appdata clear is the sync layer's finding
    // that the local data must not be trusted, and an operator stopping the app
    // says nothing about that - dropping it here would lose it for good, since
    // the sync layer marks a component processed before it asks.
    if (stopped) appReconciler.clearControllerDesired(id);
  }
  return { ids, actuated: allActuated, appName };
}

/**
 * What the containers are actually doing, once the reconciler has had its pass.
 *
 * `actuated` says a pass ran, not that it achieved anything: a pass that finds
 * docker unreachable completes by deferring. So the answer to "is it stopped"
 * comes from probing, and dockerActual is the probe that can tell a container
 * being gone from docker being unreachable - which is the difference between
 * reporting done and reporting pending.
 * @param {string[]} ids Component identifiers.
 * @returns {Promise<{settled: boolean, reason: string|null}>}
 */
async function containersReachedStopped(ids) {
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    const actual = await appReconciler.dockerActual(id);
    if (!actual.reachable) return { settled: false, reason: 'docker is not reachable' };
    // Nothing there is not the same as stopped. dockerActual distinguishes the two
    // and this read the pair as one, so a command against a container that does not
    // exist settled - and answered "stopped" for something that was never running.
    if (!actual.exists) return { settled: false, reason: 'it is not installed on this node' };
    if (actual.running) return { settled: false, reason: 'the reconciler has not stopped it yet' };
  }
  return { settled: true, reason: null };
}

// Why the reconciler has not done what the operator asked, in the operator's
// terms. The election cases are not failures: a synced component runs on the
// node the election made the writer, so "not started" is the correct outcome
// elsewhere and saying so is more use than a generic wait.
const PENDING_REASONS = {
  awaitingController: 'waiting for the election',
  startAwaitsElection: 'waiting for the election',
  controllerDesired: 'the election has not made this node the writer',
  policy: 'its restart policy does not allow it to run',
  invalidSpec: 'its specification cannot be actuated',
  notInstalled: 'it is not installed on this node',
  restoreUnfinished: 'a restore of its data did not finish: restore it again, or start it to keep its data as it is',
  operationHold: 'a backup or restore holds it',
};

/**
 * The reconciler's own reason for leaving a component as it is.
 * @param {string} id Component identifier.
 * @param {string} fallback Said when the verdict carries no reason to report.
 * @returns {Promise<string>}
 */
async function pendingReason(id, fallback) {
  let verdict;
  try {
    verdict = await appReconciler.desiredRunState(id);
  } catch (err) {
    return `its state could not be read: ${err.message}`;
  }
  return PENDING_REASONS[verdict.reason] || fallback;
}

/**
 * What the containers are actually doing, once the reconciler has had its pass.
 *
 * The mirror of containersReachedStopped, with one asymmetry: a container that
 * is not running may be one the reconciler is right to leave alone, so the
 * reason comes from the reconciler's own verdict rather than from the absence.
 *
 * @param {string[]} ids Component identifiers.
 * @returns {Promise<{settled: boolean, reason: string|null}>}
 */
async function containersReachedRunning(ids) {
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    const actual = await appReconciler.dockerActual(id);
    if (!actual.reachable) return { settled: false, reason: 'docker is not reachable' };
    if (actual.running) {
      // eslint-disable-next-line no-continue
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    return { settled: false, reason: await pendingReason(id, 'the reconciler has not started it yet') };
  }
  return { settled: true, reason: null };
}

/**
 * Whether the restart the operator asked for has been carried out, once the
 * reconciler has had its pass.
 *
 * A running container is not the answer: a pass that takes no action leaves it
 * running exactly as it was. The restart is carried out when the generation the
 * request raised has been actuated - by a bounce of a running container, or by
 * the start of a stopped one.
 *
 * @param {string[]} ids Component identifiers.
 * @returns {Promise<{settled: boolean, reason: string|null}>}
 */
async function containersRestarted(ids) {
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    const state = await appsRuntimeState.getState(id).catch(() => null);
    if (!state) return { settled: false, reason: 'its state could not be read' };
    if ((state.actuatedRestartGeneration ?? 0) < (state.restartGeneration ?? 0)) {
      // eslint-disable-next-line no-await-in-loop
      return { settled: false, reason: await pendingReason(id, 'the reconciler has not restarted it yet') };
    }
  }
  return containersReachedRunning(ids);
}

/**
 * Start an application
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appStart(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    let { global } = req.params;
    global = global || req.query.global || false;
    global = serviceHelper.ensureBoolean(global);

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    // Use dynamic require to avoid circular dependency
    // eslint-disable-next-line global-require
    const verificationHelper = require('../verificationHelper');
    // This refuses the node operator, and whether someone
    // else's app runs is not theirs to decide. The same gate appkill and
    // appremove ask for; the argument is on verifyAppOwnerOrFluxTeamSession.
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      return res.json(errMessage);
    }

    if (global) {
      executeAppGlobalCommand(appname, 'appstart', authOf(req), undefined, startHere); // do not wait
      const appResponse = messageHelper.createSuccessMessage(`${appname} queried for global start`);
      return res.json(appResponse);
    }

    // THE RECONCILER STARTS IT, NOT THIS HANDLER.
    //
    // Clearing the lock is the whole of an operator start: whether the container
    // may run is a decision the election already owns for a g:/r: component, and
    // the reconciler consults it on every pass. The component the election
    // decides keeps its lock until the election has decided - see
    // setAppOperatorStopped. A handler that also probed docker
    // was asking a different question - "is this container running now" as a proxy
    // for "should this node be running it" - and those diverge both ways: a
    // primary whose container is stopped was refused a start, a standby whose
    // container happened to be up was started.
    //
    // awaitPass holds this handler until the pass has run, so a success still
    // means the container is running in the same wall-clock the direct call took.
    // Which components this addresses - and whether the app or component even
    // exists here - is resolved from what the app is made of, in one place.
    const { ids, actuated, appName: startedName } = await setAppOperatorStopped(appname, false, { awaitPass: true });

    // A pass that completed is not a container that started - docker being
    // unreachable completes by deferring, and a synced component the election
    // holds elsewhere is a pass that correctly did nothing. Probe rather than
    // infer, and name which of the two it was.
    const outcome = actuated
      ? await containersReachedRunning(ids)
      : { settled: false, reason: 'no reconcile has run yet' };

    if (!outcome.settled) {
      // Accepted, not applied. The intent is durable and the reconciler converges
      // on it; where the reason is the election, "not started here" is the correct
      // outcome rather than a failure, and the operator is told which it is.
      const pending = messageHelper.createDataMessage(
        `Application ${startedName} will be started: ${outcome.reason}`,
      );
      return res.json(pending);
    }

    const appResponse = messageHelper.createDataMessage(`Application ${startedName} started`);
    return res.json(appResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res.json(errorResponse);
  }
}

/**
 * Stop an application
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appStop(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    let { global } = req.params;
    global = global || req.query.global || false;
    global = serviceHelper.ensureBoolean(global);

    if (!appname) {
      throw new Error('No Flux App specified');
    }
    // eslint-disable-next-line global-require

    const mainAppName = appname.split('_')[1] || appname;

    // Use dynamic require to avoid circular dependency
    // eslint-disable-next-line global-require
    const verificationHelper = require('../verificationHelper');
    // This refuses the node operator, and whether someone
    // else's app runs is not theirs to decide. The same gate appkill and
    // appremove ask for; the argument is on verifyAppOwnerOrFluxTeamSession.
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      return res.json(errMessage);
    }

    if (global) {
      executeAppGlobalCommand(appname, 'appstop', authOf(req), undefined, stopHere); // do not wait
      const appResponse = messageHelper.createSuccessMessage(`${appname} queried for global stop`);
      return res.json(appResponse);
    }

    // THE RECONCILER STOPS IT, NOT THIS HANDLER.
    //
    // Two things drove the container before this: the handler called
    // appDockerStop directly while the reconciler actuated off its own per-key
    // queue. Two writers to one container is what made an operator stop
    // interleave with a pass - the pass read the lock, the stop landed, the pass
    // started the container it had already decided to start. Writing the intent
    // and letting the single actuator converge removes the second writer rather
    // than narrowing the window between them.
    //
    // The contract is unchanged: awaitPass holds this handler until the pass has
    // run, so a success still means the container is stopped, in the same
    // wall-clock the direct call took.
    //
    // Monitoring goes with the container, so the reconciler turns it off when it
    // stops one. Doing it here stopped the sampler for a container the stop had
    // not reached - an unreachable docker left it running and unwatched.
    // Which components this addresses - and whether the app or component even
    // exists here - is resolved from what the app is made of, in one place.
    const { ids, actuated, appName: stoppedName } = await setAppOperatorStopped(appname, true, { awaitPass: true });

    // A pass that completed is not a container that stopped - docker being
    // unreachable completes by deferring. Probe rather than infer, so a stop
    // that has not happened yet is never reported as one that has.
    const outcome = actuated
      ? await containersReachedStopped(ids)
      : { settled: false, reason: 'no reconcile has run yet' };

    if (!outcome.settled) {
      // Accepted, not applied. The intent is durable and the reconciler will
      // converge, so an error here would be false - the old direct call threw
      // in exactly this case, after the lock had already been written.
      const pending = messageHelper.createDataMessage(
        `Application ${stoppedName} will be stopped: ${outcome.reason}`,
      );
      return res.json(pending);
    }

    const appResponse = messageHelper.createDataMessage(`Application ${stoppedName} stopped`);
    return res.json(appResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res.json(errorResponse);
  }
}

/**
 * Restart an application
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appRestart(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    let { global } = req.params;
    global = global || req.query.global || false;
    global = serviceHelper.ensureBoolean(global);

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    // Use dynamic require to avoid circular dependency
    // eslint-disable-next-line global-require
    const verificationHelper = require('../verificationHelper');
    // This refuses the node operator, and whether someone
    // else's app runs is not theirs to decide. The same gate appkill and
    // appremove ask for; the argument is on verifyAppOwnerOrFluxTeamSession.
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      return res.json(errMessage);
    }

    // Another instance's restore asks this one to read the data it replaced: what
    // runs is restarted, and what its owner stopped stays stopped.
    //
    // A STOPGAP. This is another node's instruction carried on the owner's restart
    // route, switched by a query flag, and authorised by the owner's zelidauth that
    // the restoring node forwards - a bearer credential every receiving node can
    // replay as the owner for as long as it is valid. It is replaced by an
    // instruction the owner signs for this one restart, and the flag and this
    // branch go with it. It restarts this node only, so it is refused with global.
    const unlessStopped = serviceHelper.ensureBoolean(req.query?.unlessstopped || false);
    if (unlessStopped && global) {
      throw new Error('unlessstopped restarts this node only, and cannot be combined with global');
    }
    if (unlessStopped) {
      const { restarted, appName: restartedName } = await restartUnlessStopped(appname);
      return res.json(messageHelper.createDataMessage(restarted.length
        ? `Application ${restartedName} will be restarted: ${restarted.join(', ')}`
        : `Application ${restartedName} was not restarted: its owner stopped it`));
    }

    if (global) {
      executeAppGlobalCommand(appname, 'apprestart', authOf(req), undefined, restartHere); // do not wait
      const appResponse = messageHelper.createSuccessMessage(`${appname} queried for global restart`);
      return res.json(appResponse);
    }

    // A RESTART IS DESIRED STATE, NOT A DOCKER CALL.
    //
    // "Make it run now" is the lock cleared and the restart generation raised.
    // The reconciler bounces a running container once the generation passes the
    // one it last actuated, and a stopped container is simply started - which is
    // the same request satisfied. Expressing it as a level rather than an action
    // is what removes the race: there is no window between this handler deciding
    // and the reconciler deciding, because only one of them decides.
    // Which components this addresses - and whether the app or component even
    // exists here - is resolved from what the app is made of, in one place.
    const { ids, actuated, appName: restartedName } = await setAppOperatorStopped(appname, false, { awaitPass: true, alsoRestart: true });

    const outcome = actuated
      ? await containersRestarted(ids)
      : { settled: false, reason: 'no reconcile has run yet' };

    if (!outcome.settled) {
      const pending = messageHelper.createDataMessage(
        `Application ${restartedName} will be restarted: ${outcome.reason}`,
      );
      return res.json(pending);
    }

    const appResponse = messageHelper.createDataMessage(`Application ${restartedName} restarted`);
    return res.json(appResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res.json(errorResponse);
  }
}

/**
 * Kill an application
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appKill(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;

    if (!appname) {
      throw new Error('No Flux App specified');
    }

    const mainAppName = appname.split('_')[1] || appname;

    // Use dynamic require to avoid circular dependency
    // eslint-disable-next-line global-require
    const verificationHelper = require('../verificationHelper');
    // This refuses the node operator, and a hard kill of
    // someone else's app is not theirs to order. The owner and the flux team
    // only, as for every other verb that decides whether the app runs.
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (!authorized) {
      const errMessage = messageHelper.errUnauthorizedMessage();
      return res.json(errMessage);
    }

    // A kill is a stop that carries a signal, so it is the same desired state
    // with a mode: the lock, plus force. The reconciler reads the mode where it
    // stops the container, which keeps the choice of signal beside the decision
    // to stop rather than in a handler racing it.
    // Which components this addresses - and whether the app or component even
    // exists here - is resolved from what the app is made of, in one place.
    const { ids, actuated, appName: killedName } = await setAppOperatorStopped(appname, true, { awaitPass: true, force: true });

    const outcome = actuated
      ? await containersReachedStopped(ids)
      : { settled: false, reason: 'no reconcile has run yet' };

    if (!outcome.settled) {
      const pending = messageHelper.createDataMessage(
        `Application ${killedName} will be killed: ${outcome.reason}`,
      );
      return res.json(pending);
    }

    const appResponse = messageHelper.createDataMessage(`Application ${killedName} killed`);
    return res.json(appResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res.json(errorResponse);
  }
}

/**
 * Pause and unpause were removed: docker reports a paused container as running, so the
 * reconciler and the load balancer both treat it as healthy and keep routing to it,
 * while nothing in FluxOS can see that it is frozen. The routes answer with an error
 * rather than a success so a caller is not told the container stopped when it has not.
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function deprecatedPauseResponse(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;

    if (appname) {
      // Validated before anything is done with it. Express's default extended
      // query parser turns ?appname=a&appname=b into an ARRAY and ?appname[x]=1
      // into an object, neither of which has .split - and this runs ahead of
      // verifyPrivilege because the app name is what the privilege is scoped to,
      // so it is reachable unauthenticated from the open internet.
      //
      // Unguarded, the rejection was dropped and the response never written: the
      // socket stayed open with nothing left to answer it, since fluxServer sets
      // a two-hour requestTimeout and node stops applying it once the request has
      // been received.
      if (typeof appname !== 'string') {
        throw new Error('Invalid Flux App name specified');
      }
      const mainAppName = appname.split('_')[1] || appname;
      // eslint-disable-next-line global-require
      const verificationHelper = require('../verificationHelper');
      const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
      if (!authorized) {
        const errMessage = messageHelper.errUnauthorizedMessage();
        return res.json(errMessage);
      }
    }

    const errorResponse = messageHelper.createErrorMessage(
      'Pausing applications is no longer supported. Use appstop to stop an application.',
      'Deprecated',
      410,
    );
    return res.json(errorResponse);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(
      error.message || error,
      error.name,
      error.code,
    );
    return res.json(errorResponse);
  }
}

/**
 * Pause an application
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appPause(req, res) {
  return deprecatedPauseResponse(req, res);
}

/**
 * Unpause an application
 * @param {object} req - Request object
 * @param {object} res - Response object
 * @returns {object} Response message
 */
async function appUnpause(req, res) {
  return deprecatedPauseResponse(req, res);
}
// Nothing in this module drives a container. Every route here records the
// operator's desired state and lets the reconciler actuate it.

/**
 * To stop all non Flux running apps. Executes continuously at regular intervals.
 *
 * What is kept is everything FluxOS owns, not everything that is an app: the
 * node runs short-lived containers of its own - a file operation is one - and
 * those are unnamed, so docker gives them a random name that no prefix test can
 * tell from a tenant's. Selecting on the ownership label instead means a long
 * copy is not stopped out from under its caller by a sweep that runs every two
 * hours.
 */
async function stopAllNonFluxRunningApps() {
  try {
    log.info('Running non Flux apps check...');
    let apps = await dockerService.dockerListContainers(false);
    apps = apps.filter((app) => !dockerService.isFluxOwnedContainer(app));
    if (apps.length > 0) {
      log.info(`Found ${apps.length} apps to be stopped...`);
      // eslint-disable-next-line no-restricted-syntax
      for (const app of apps) {
        try {
          log.info(`Stopping non Flux app ${app.Names[0]}`);
          // eslint-disable-next-line no-await-in-loop
          await dockerService.appDockerStop(app.Id); // continue if failed to stop one app
          log.info(`Non Flux app ${app.Names[0]} stopped.`);
        } catch (error) {
          log.error(`Failed to stop non Flux app ${app.Names[0]}.`);
        }
      }
    } else {
      log.info('Only Flux apps are running.');
    }
    setTimeout(() => {
      stopAllNonFluxRunningApps();
    }, 2 * 60 * 60 * 1000); // execute every 2h
  } catch (error) {
    log.error(error);
    setTimeout(() => {
      stopAllNonFluxRunningApps();
    }, 30 * 60 * 1000); // In case of an error execute after 30m
  }
}

/**
 * Restarts the components of an app here that their owner has not stopped, and
 * changes no stop lock and no restore record. A component whose lock cannot be
 * read is not restarted: an unread lock is not an absent one. An owner action:
 * refused while another operation holds the app.
 * @param {string} appname Application or component name.
 * @returns {Promise<{ids: string[], restarted: string[], appName: string}>}
 */
function restartUnlessStopped(appname) {
  return asOwnerAction(appname, () => restartRunning(appname));
}

async function restartRunning(appname) {
  const { ids, appName } = await operatorTargetIds(appname);
  const restarted = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    await appReconciler.applyIntent(id, async () => {
      const stopped = await appsRuntimeState.operatorStoppedOrThrow(id).catch((error) => {
        log.warn(`restartUnlessStopped - ${id}: not restarted, its stop lock could not be read: ${error.message}`);
        return true;
      });
      if (!stopped) {
        await appsRuntimeState.requestRestart(id);
        restarted.push(id);
      }
      fluxEventBus.publish('app:restartRequested', { identifier: dockerService.getBaseAppName(id), restarted: !stopped });
    });
  }
  return { ids, restarted, appName };
}

/**
 * Each component of an app on this node: whether its container runs, whether
 * the reconciler means it to, and its reason when it does not - an operator stop,
 * an unfinished restore, a backup or restore holding it, the election, its
 * restart policy; whether its container exists, when its current or last run
 * began, and Docker's health-check verdict. The app's owner and the Flux team, who start and stop it.
 * @param {object} req Request with `appname` in params or query.
 * @param {object} res Response.
 * @returns {Promise<object>}
 */
async function componentStates(req, res) {
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname;
    if (!appname) {
      throw new Error('No Flux App specified');
    }
    const mainAppName = appname.split('_')[1] || appname;
    // eslint-disable-next-line global-require
    const verificationHelper = require('../verificationHelper');
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: mainAppName });
    if (!authorized) {
      return res.json(messageHelper.errUnauthorizedMessage());
    }
    const { ids } = await operatorTargetIds(appname);
    const states = await Promise.all(ids.map(async (id) => {
      const actual = await appReconciler.dockerActual(id);
      const verdict = await appReconciler.desiredRunState(id, actual);
      return {
        component: id,
        // null when docker could not tell
        running: actual.reachable === false || actual.indeterminate ? null : actual.running === true,
        // null while a component the election decides has no decision yet
        desired: verdict.desired,
        reason: verdict.reason ?? null,
        // null when docker could not tell
        exists: actual.reachable === false ? null : actual.exists === true,
        // ms since the epoch; null when docker could not tell or it never started
        startedAt: actual.startedAt ?? null,
        // 'starting', 'healthy' or 'unhealthy'; null without a health check
        health: actual.health ?? null,
      };
    }));
    return res.json(messageHelper.createDataMessage(states));
  } catch (error) {
    log.error(error);
    return res.json(messageHelper.createErrorMessage(error.message, error.name, error.code));
  }
}

module.exports = {
  componentStates,
  restartUnlessStopped,
  executeAppGlobalCommand,
  deliverGlobalCommand,
  appStart,
  appStop,
  appRestart,
  appKill,
  appPause,
  appUnpause,
  stopAllNonFluxRunningApps,
};
