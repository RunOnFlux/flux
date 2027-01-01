// App Spawner - Handles automatic spawning of global applications
const config = require('config');
const dbHelper = require('../dbHelper');
const generalService = require('../generalService');
const benchmarkService = require('../benchmarkService');
const fluxNetworkHelper = require('../fluxNetworkHelper');
const nodeDosState = require('../nodeDosState');
const geolocationService = require('../geolocationService');
const daemonServiceMiscRpcs = require('../daemonService/daemonServiceMiscRpcs');
const log = require('../../lib/log');
const { extractIp, extractPort, socketAddressesMatch } = require('../utils/socketAddressUtils');
const { collateralOutpoint, nodesNameThisNode } = require('../utils/nodePinning');
const { compareInstallingClaims, compareInstanceSeniority, describeRanking } = require('../utils/instanceOrdering');

// Import modular services
const appQueryService = require('../appQuery/appQueryService');

// What this node last concluded about each app: the stage that removed it from
// the candidate list, or 'candidate' when it survived to the draw.
//
// Kept so the verdict can be published on CHANGE ONLY. "This pass passed over
// that app" is true every pass for every app the fleet already covers - it is a
// fact about the clock, and fluxEventBus says plainly that a cadence is a
// counter, not an event. What actually happens, rarely, is a verdict FLIPPING:
// an app this node was excluded from becoming one it may take again, which is
// the thing a caller wants to know and the thing no log line makes assertable.
const lastCandidacy = new Map();

// The spawn cache's entry for an app this node found covered by running copies. It says
// nothing once the app is short again, unlike an attempt the node made, which paces the
// app for the cache's twelve hours: candidates are the apps short of their count, so the
// entry keeps a covered app from being looked at and leaves a short one to be taken.
const APP_COVERED = 'covered';

/**
 * Which stage removed each app, from the survivor snapshots taken through the
 * filter chain: tallied every pass (spawner:verdict, by app and stage), and
 * published only when the answer changed since last pass.
 *
 * @param {Array<[string, Set<string>]>} stages Ordered [stageName, names still in].
 */
function publishCandidacyChanges(stages) {
  if (!stages.length) return;
  const [, initial] = stages[0];
  const verdicts = new Map();
  for (const name of initial) {
    let stage = 'candidate';
    for (let i = 1; i < stages.length; i += 1) {
      if (!stages[i][1].has(name)) { stage = stages[i][0]; break; }
    }
    verdicts.set(name, stage);
  }
  for (const [name, stage] of verdicts) {
    fluxEventBus.count('spawner:verdict', name, stage);
    if (lastCandidacy.get(name) === stage) continue;
    lastCandidacy.set(name, stage);
    fluxEventBus.publish('spawner:candidacy', { name, stage, candidate: stage === 'candidate' });
  }
  for (const name of [...lastCandidacy.keys()]) {
    if (!verdicts.has(name)) lastCandidacy.delete(name);
  }
}
const resourceQueryService = require('../appQuery/resourceQueryService');
const messageStore = require('../appMessaging/messageStore');
const registryManager = require('../appDatabase/registryManager');
const imageManager = require('../appSecurity/imageManager');
const hwRequirements = require('../appRequirements/hwRequirements');
const portManager = require('../appNetwork/portManager');
const appUtilities = require('../utils/appUtilities');
const mountParser = require('../utils/mountParser');
const ipLocationStore = require('../appPlacement/ipLocationStore');
const placementFeasibility = require('../appPlacement/placementFeasibility');
const placementRule = require('../appPlacement/placementRule');
const geolocationMode = require('../appPlacement/geolocationMode');
const systemIntegration = require('../appSystem/systemIntegration');
const globalState = require('../utils/globalState');
const enterpriseNetwork = require('../utils/enterpriseNetwork');
const { FluxCacheManager } = require('../utils/cacheManager');
const appInstaller = require('./appInstaller');
const { InstallOutcome } = require('../utils/installOutcome');
const appUninstaller = require('./appUninstaller');
const { appSyncEvents, EVENTS: SYNC_EVENTS } = require('../utils/appSyncEvents');
const fluxEventBus = require('../utils/fluxEventBus');
const outboundPathService = require('../outboundPathService');
const spawnerControl = require('../utils/spawnerControl');
const upnpd = require('../upnpd');

let appsCountAvailableToInstallOnMyNode = 0;

const collisionWaitMs = config.fluxapps.installCollisionWaitMs;
const { spawnReconfirmDelayMs } = config.fluxapps;

/**
 * Whether an application keeps a synced volume.
 *
 * Canonical classification: sync flags are only valid on the primary mount, so a
 * g:/r:/s: in an invalid position (or inside a word like 'logs:') is NOT a synced app.
 * @param {object} appSpecifications
 * @returns {boolean}
 */
function isSyncedApp(appSpecifications) {
  if (appSpecifications.version <= 3) {
    return mountParser.isSyncedComponent(appSpecifications.containerData);
  }
  return appSpecifications.compose.some((comp) => mountParser.isSyncedComponent(comp.containerData));
}

/**
 * The apps short of instances, from the candidates the aggregation found.
 *
 * An app with a geolocation whose copies leave by the count in its region
 * (placementRule) is short while its region holds fewer than its instance count,
 * however many copies it has outside it: those stay until copies in the region
 * take their place. Its `actual` is then what its region holds, and `total` every
 * copy. An enterprise app whose rule this node has not yet read is counted as
 * such an app; the rule is read when it is drawn.
 * @param {Array<object>} candidates Rows of the aggregation.
 * @returns {Promise<Array<object>>}
 */
async function shortApps(candidates) {
  const short = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const app of candidates) {
    const { locations = [], ...rest } = app;
    const row = { ...rest, geolocation: rest.geolocation ?? [] };
    let rule = null;
    if (row.geolocation.length) {
      rule = row.enterprise
        ? placementRule.knownRule(row.hash)
        // eslint-disable-next-line no-await-in-loop
        : await placementRule.placementRuleOf(row).catch(() => null);
    }
    const regionCounting = rule ? rule.regionCounting : Boolean(row.enterprise && row.geolocation.length);
    const total = row.actual;
    const held = regionCounting ? placementFeasibility.countInRegion(locations, row.geolocation) : total;
    if (held < row.required || total < row.required) {
      short.push({
        ...row,
        actual: held,
        total,
        regionCounting,
        mode: rule?.mode ?? geolocationMode.GeolocationMode.STRICT,
      });
    }
  }
  return short;
}

/**
 * One spawner pass, as the spawner's loop runs it.
 * @returns {Promise<number>} The ms until the next pass.
 */
async function spawnPass() {
  try {
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SPAWNER_BEFORE_PASS);
    return await trySpawningGlobalApplication();
  } catch (error) {
    // stopped before its attempt began; the loop is not run again until started
    if (error instanceof spawnerControl.SpawnerStopped) return 0;
    log.error(`trySpawningGlobalApplication - ${error.message}`);
    return config.fluxapps.installation.delay * 1000;
  }
}

function initialize() {
  spawnerControl.setRunner(spawnPass);
  appSyncEvents.on(SYNC_EVENTS.SPAWNER_READY, () => {
    log.info('AppSyncOrchestrator signals ready, starting spawn loop');
    globalState.spawnerPaused = false;
    fluxEventBus.publish('spawner:resumed', {});
    spawnerControl.setReady(true);
  });
  appSyncEvents.on(SYNC_EVENTS.READINESS_LOST, () => {
    log.warn('AppSyncOrchestrator signals readiness lost, stopping the spawner and its attempt in flight');
    globalState.spawnerPaused = true;
    fluxEventBus.publish('spawner:paused', {});
    spawnerControl.setReady(false).then(() => log.info('Spawn loop exited (paused)'));
  });
}

// Note: Docker Hub error classification and caching is now handled by imageManager.js
// which uses structured error metadata from imageVerifier.js for accurate classification
// This spawner cache serves as an additional layer to prevent repeated spawn attempts

/**
 * Try spawning a global application that needs more instances
 * This is the main function that continuously checks for applications that need more instances
 * and attempts to spawn them on this node if it meets the requirements
 *
 * An attempt runs its checks in this order, cheapest first, and stops at the first
 * that refuses. The port test is the dearest - a mapping on the router for each
 * port, read by a peer - and runs last, after everything that can still stand the
 * attempt down:
 *
 *   1. image blocklist, committed resources, hardware, ports this node's apps hold
 *   2. instance count, domain share, reachable syncthing peers, static-IP and
 *      capacity deferrals, architecture, the image in its registry, instance count
 *   3. a sibling behind this node's address holding a port - a signed request to
 *      each Flux node that shares this public address
 *   4. the installing claim, the collision wait and the checks that settle its race
 *   5. the port test
 *   6. the install, which keeps the port test's mappings
 *
 * A refusal after the claim withdraws it.
 * @returns {Promise<void>}
 */
async function trySpawningGlobalApplication() {
  const installDelay = config.fluxapps.installation.delay * 1000;
  // Acquisition waits on the network policy the way it waits on the database. Until the
  // node->owners map has been obtained this node cannot tell "I am not an enterprise node"
  // from "I do not know yet", and the two demand opposite behaviour: the first may take
  // any app going, the second must take none. Guessing the first is how an enterprise node
  // fills with apps it must not host and has them removed from under it minutes later.
  if (!globalState.policyReady) {
    log.info('Network policy not yet obtained. Global applications will not be installed');
    fluxEventBus.publish('spawner:blocked', { reason: 'policy_not_ready' });
    return installDelay;
  }
  // The port test and the install map through the router only on a node that maps through
  // UPnP, which flux-upnpd says as it starts: until then neither can be done right.
  if (!upnpd.upnpKnown()) {
    log.info('Not yet known whether this node maps its ports through UPnP. Global applications wait for it');
    fluxEventBus.publish('spawner:blocked', { reason: 'upnp_unknown' });
    await upnpd.whenUpnpKnown();
  }
  const isEnterprise = enterpriseNetwork.getCachedEnterpriseIdentity();
  if (isEnterprise === null) {
    log.info('Flux enterprise identity not yet resolved');
    fluxEventBus.publish('spawner:blocked', { reason: 'enterprise_unresolved' });
    return installDelay;
  }
  let { shortDelayTime, delayTime } = enterpriseNetwork.getSpawnDelays(isEnterprise, 0);
  let appHash = null;
  // The ports this attempt's port test kept mapped for the installation, and
  // the holder they are kept for: released when the attempt ends, which leaves
  // whatever the installation has mapped since.
  let testedPorts = null;
  // Withdraws this attempt's installing claim, from the claim until the install
  // has run: an attempt the spawner was stopped in withdraws it.
  let withdrawClaim = null;
  // The app this attempt chose, and whether the attempt installed it.
  let chosenApp = null;
  let installed = false;
  const attempt = spawnerControl.beginAttempt();
  try {
    const synced = await generalService.checkSynced();
    if (synced !== true) {
      log.info('Flux not yet synced');
      fluxEventBus.publish('spawner:blocked', { reason: 'not_synced' });
      return installDelay;
    }

    if (!globalState.appDatabase.ready) {
      log.info('DB not yet ready, waiting for orchestrator');
      fluxEventBus.publish('spawner:blocked', { reason: 'db_not_ready' });
      return installDelay;
    }

    if (nodeDosState.isNodeDos()) {
      log.info('Node is in DOS state. Global applications will not be installed');
      fluxEventBus.publish('spawner:blocked', { reason: 'dos' });
      return installDelay;
    }

    if (fluxNetworkHelper.isPlacementHeld()) {
      log.info(`Node held back from new placements (${fluxNetworkHelper.getPlacementHold()}). Global applications will not be installed`);
      fluxEventBus.publish('spawner:blocked', { reason: 'placement_hold' });
      return installDelay;
    }

    let isNodeConfirmed = false;
    isNodeConfirmed = await generalService.isNodeStatusConfirmed().catch(() => null);
    if (!isNodeConfirmed) {
      log.info('Flux Node not Confirmed. Global applications will not be installed');
      fluxEventBus.publish('spawner:blocked', { reason: 'not_confirmed' });
      globalState.fluxNodeWasNotConfirmedOnLastCheck = true;
      return installDelay;
    }

    if (globalState.firstExecutionAfterItsSynced === true) {
      log.info('Explorer Synced, checking for expired apps');
      await registryManager.expireGlobalApplications();
      globalState.firstExecutionAfterItsSynced = false;
    }

    if (globalState.fluxNodeWasAlreadyConfirmed && globalState.fluxNodeWasNotConfirmedOnLastCheck) {
      globalState.fluxNodeWasNotConfirmedOnLastCheck = false;
      return spawnReconfirmDelayMs;
    }
    globalState.fluxNodeWasAlreadyConfirmed = true;

    const benchmarkResponse = await benchmarkService.getBenchmarks();
    if (benchmarkResponse.status === 'error') {
      log.info('FluxBench status Error. Global applications will not be installed');
      return installDelay;
    }
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (localSocketAddr) log.info(`Gathered IP ${localSocketAddr}`);
    if (localSocketAddr === null) {
      throw new Error('Unable to detect Flux IP address');
    }

    // Our address without the port, derived once. It was being recomputed in
    // four places under three different names, so nothing told a reader they
    // were the same value.
    const localIp = extractIp(localSocketAddr);

    // The other way a spec can name this node. Resolved once per pass beside the
    // address, because the filters below run inside .filter() and cannot await, and
    // because obtainNodeCollateralInformation is a daemon RPC per call. A failure
    // narrows pin matching to addresses rather than stopping the pass.
    const myOutpoint = collateralOutpoint(
      await generalService.obtainNodeCollateralInformation().catch((error) => {
        log.warn(`trySpawningGlobalApplication - could not resolve node collateral, pins naming this node by collateral will not match: ${error.message}`);
        return null;
      }),
    );

    const runningApps = await appQueryService.listRunningApps();
    if (runningApps.status !== 'success') {
      throw new Error('trySpawningGlobalApplication - Unable to check running apps on this Flux');
    }
    // Counted by what is installed, running or not: a node's report names every app
    // it holds, and no node takes a report naming more than maxAppsPerNode.
    const appsHeld = await appQueryService.installedApps();
    if (appsHeld.status !== 'success') {
      throw new Error('trySpawningGlobalApplication - Unable to check installed apps on this Flux');
    }
    if (appsHeld.data.length >= config.fluxapps.maxAppsPerNode) {
      log.info(`trySpawningGlobalApplication - Node at max apps capacity (${appsHeld.data.length}/${config.fluxapps.maxAppsPerNode})`);
      return delayTime;
    }

    // get all the applications list names missing instances
    // eslint-disable-next-line global-require
    const { globalAppsInformation } = require('../utils/appConstants');
    const syncStatus = daemonServiceMiscRpcs.isDaemonSynced();
    const currentHeight = syncStatus.data.height;
    const ponFork = config.fluxapps.daemonPONFork;
    const { blocksLasting } = config.fluxapps;
    const minBlocksAllowance = config.fluxapps.newMinBlocksAllowance;
    const pipeline = [
      // Filter out apps that are expired or expiring within minBlocksAllowance (100) blocks
      {
        $addFields: {
          _expireIn: {
            $ifNull: [
              '$expire',
              {
                $cond: {
                  if: { $gte: ['$height', ponFork] },
                  then: blocksLasting * 4,
                  else: blocksLasting,
                },
              },
            ],
          },
        },
      },
      {
        $addFields: {
          _actualExpirationHeight: {
            $cond: {
              if: { $lt: ['$height', ponFork] },
              then: {
                $cond: {
                  if: { $lte: [{ $add: ['$height', '$_expireIn'] }, ponFork] },
                  then: { $add: ['$height', '$_expireIn'] },
                  else: {
                    $add: [
                      ponFork,
                      { $multiply: [
                        { $subtract: [{ $add: ['$height', '$_expireIn'] }, ponFork] },
                        4,
                      ] },
                    ],
                  },
                },
              },
              else: { $add: ['$height', '$_expireIn'] },
            },
          },
        },
      },
      {
        $match: {
          _actualExpirationHeight: { $gt: currentHeight + minBlocksAllowance },
        },
      },
      {
        $lookup: {
          from: 'zelappslocation',
          localField: 'name',
          foreignField: 'name',
          as: 'locations',
        },
      },
      {
        $addFields: {
          actual: { $size: '$locations.name' },
        },
      },
      // An app with a geolocation stays a candidate at its instance count: its
      // region can hold fewer (placementRule), which is counted below.
      {
        $match: {
          $or: [
            { $expr: { $lt: ['$actual', { $ifNull: ['$instances', 3] }] } },
            { 'geolocation.0': { $exists: true } },
          ],
        },
      },
      {
        $project: {
          _id: 0,
          name: '$name',
          actual: '$actual',
          required: { $ifNull: ['$instances', 3] },
          nodes: { $ifNull: ['$nodes', []] },
          geolocation: { $ifNull: ['$geolocation', []] },
          hash: '$hash',
          version: '$version',
          enterprise: '$enterprise',
          owner: '$owner',
          description: '$description',
          containerData: '$containerData',
          compose: {
            $map: {
              input: { $ifNull: ['$compose', []] },
              as: 'component',
              in: { name: '$$component.name', containerData: '$$component.containerData' },
            },
          },
          locations: '$locations.ip',
        },
      },
      { $sort: { name: 1 } },
    ];

    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);
    log.info('trySpawningGlobalApplication - Checking for apps that are missing instances on the network.');
    let globalAppNamesLocation = await shortApps(await dbHelper.aggregateInDatabase(database, globalAppsInformation, pipeline));
    const numberOfGlobalApps = globalAppNamesLocation.length;
    if (!numberOfGlobalApps) {
      log.info('trySpawningGlobalApplication - No installable application found');
      return delayTime;
    }
    log.info(`trySpawningGlobalApplication - Found ${numberOfGlobalApps} apps that are missing instances on the network.`);

    let appToRun = null;
    let appToRunAux = null;
    let minInstances = null;
    let appFromAppsToBeCheckedLater = false;
    let appFromAppsSyncthingToBeCheckedLater = false;
    // Set when the app comes back from a domain-share deferral: the better-placed
    // domains have had their turn and did not take it.
    let shareDeferralServed = false;
    const { appsToBeCheckedLater, appsSyncthingToBeCheckedLater, departingApps } = globalState;
    // An app this node is removing stays queued until its removal has finished.
    const isDue = (app) => app.timeToCheck <= Date.now() && !departingApps.has(app.appName);
    const appIndex = appsToBeCheckedLater.findIndex(isDue);
    const appSyncthingIndex = appsSyncthingToBeCheckedLater.findIndex(isDue);
    let runningAppList = [];
    let installingAppList = [];

    if (appIndex >= 0) {
      appToRun = appsToBeCheckedLater[appIndex].appName;
      appHash = appsToBeCheckedLater[appIndex].hash;
      minInstances = appsToBeCheckedLater[appIndex].required;
      shareDeferralServed = appsToBeCheckedLater[appIndex].reason === 'domain_share';
      fluxEventBus.publish('spawner:deferralMatured', { appName: appToRun, reason: appsToBeCheckedLater[appIndex].reason ?? null });
      appsToBeCheckedLater.splice(appIndex, 1);
      appFromAppsToBeCheckedLater = true;
      appsCountAvailableToInstallOnMyNode = Math.max(0, appsCountAvailableToInstallOnMyNode - 1);
    } else if (appSyncthingIndex >= 0) {
      appToRun = appsSyncthingToBeCheckedLater[appSyncthingIndex].appName;
      appHash = appsSyncthingToBeCheckedLater[appSyncthingIndex].hash;
      minInstances = appsSyncthingToBeCheckedLater[appSyncthingIndex].required;
      appsSyncthingToBeCheckedLater.splice(appSyncthingIndex, 1);
      appFromAppsSyncthingToBeCheckedLater = true;
      appsCountAvailableToInstallOnMyNode = Math.max(0, appsCountAvailableToInstallOnMyNode - 1);
    } else {
      const myNodeLocation = await systemIntegration.nodeFullGeolocation();

      // Where the candidates went. Every filter below removes apps for a
      // different and entirely reasonable reason, and none of them says so - the
      // pass ends with "No app currently to be processed" whether one filter
      // dropped everything or five each took a share. From outside the process
      // that is indistinguishable from an app nobody wanted, which is how a port
      // collision looked like a placement failure for a whole day.
      const survivors = { found: globalAppNamesLocation.length };
      const nameSet = () => new Set(globalAppNamesLocation.map((app) => app.name));
      const stages = [['found', nameSet()]];

      // A blocked application is short of instances forever - it has none and can
      // never be given one - and the aggregation above asks only whether an
      // application is short. Without this filter it is drawn, refused at the
      // compliance check below, and drawn again each time this node's error cache
      // expires. Measured on 2026-09-12, blocked applications were 72 of the 173
      // the network reported short.
      //
      // Only what an application IS can be judged here: the aggregation projects
      // no repotags, and an enterprise application carries none in the clear, so
      // an image or namespace ban remains the install-time check's to make.
      const blocklist = await imageManager.getBlocklist();
      // NULL IS "COULD NOT ASK", NEVER "NOTHING IS BLOCKED". Holding the policy is not the
      // same as holding a readable blocklist: a document of the wrong shape inside a validly
      // signed bundle refuses rather than falling back, so a node with confirmed, current
      // policy reaches here with nothing to judge against. It cannot say whether an image is
      // banned, which is the posture policyReady already holds acquisition in, so the pass
      // ends here. Carrying on selects an app that the compliance check below then refuses
      // for a reason that is about this node, and records against the app for a week.
      if (!blocklist) {
        log.warn('trySpawningGlobalApplication - the blocklist cannot be read, nothing is acquired this pass');
        return delayTime;
      }
      globalAppNamesLocation = globalAppNamesLocation.filter(
        (app) => !imageManager.blockedReasonFor(blocklist, {
          name: app.name, owner: app.owner, hash: app.hash, images: null,
        }),
      );
      survivors.afterBlocklist = globalAppNamesLocation.length;
      stages.push(['afterBlocklist', nameSet()]);

      // An app this node is removing is not a candidate until the removal has
      // finished: the installer refuses it until then, and the removal would take
      // whatever was installed in its place. Dropped before the draw, so the pass
      // goes to another candidate.
      globalAppNamesLocation = globalAppNamesLocation.filter((app) => !departingApps.has(app.name));
      survivors.afterDeparting = globalAppNamesLocation.length;
      stages.push(['afterDeparting', nameSet()]);

      // filter apps that failed to install before
      globalAppNamesLocation = globalAppNamesLocation.filter((app) => !runningApps.data.find((appsRunning) => appsRunning.Names[0].slice(5) === app.name)
        && !globalState.spawnErrorsLongerAppCache.has(app.hash)
        && (!globalState.trySpawningGlobalAppCache.has(app.hash)
          || globalState.trySpawningGlobalAppCache.get(app.hash) === APP_COVERED)
        && !appsToBeCheckedLater.some((appAux) => appAux.appName === app.name));
      survivors.afterAlreadyHeldOrTried = globalAppNamesLocation.length;
      stages.push(['afterAlreadyHeldOrTried', nameSet()]);

      // A pinned spec runs on the nodes it names and nowhere else. Unpinned specs are
      // unaffected and go on to the placement rules below.
      //
      // ONE RULE FOR EVERY VERSION, and for every owner. A pin is a pin: the spec names
      // the nodes, and a node not named does not take the app whatever its version says
      // and whoever signed it. Policy decides who may PUBLISH a pin, never whether a
      // published one is worth honouring.
      //
      // Soft pinning is not a weaker guarantee, it is the absence of one: an owner pins
      // to three nodes and an hour later the app is somewhere else. For the shape the
      // enterprise owners actually deploy - one node, one instance - it is worse than
      // useless, because the app lands on a node that was not chosen and looks healthy
      // while measuring the wrong thing. Refusing to place it is the honest outcome and
      // the visible one.
      globalAppNamesLocation = globalAppNamesLocation.filter(
        (app) => app.nodes.length === 0 || nodesNameThisNode(app.nodes, localSocketAddr, myOutpoint),
      );
      // Selection uses the SAME eligibility implementation as candidate counting
      // and the install gate, over the SAME source for where this node is - the
      // published table, which is the only thing the count can read for the
      // thousands of nodes it cannot ask. Taking continent and country from the
      // node's ip-api self-report instead put this one reader on a different
      // source from the other two: measured across the fleet, the two disagree on
      // country for about one node in thirteen, and where they disagree the table
      // is right roughly eighteen times out of nineteen. A node the count credits
      // to the table's country would then never volunteer for an app pinned there,
      // and the app sits below its instance count with candidates that look
      // available.
      //
      // The self-report is the fallback, for a node the table cannot place at all
      // - the same fallback, in the same direction, as the install gate. The old
      // string-prefix filters here hid every table-vocabulary region pin from
      // spawning and stripped _NONE, which turned a no-op deny into a whole-country
      // selection ban.
      const [selfContinentCode, selfCountryCode] = (myNodeLocation ?? '').split('_');
      let myContinentCode = selfContinentCode ?? null;
      let myCountryCode = selfCountryCode ?? null;
      let myTableRegion = null;
      try {
        const localHit = await ipLocationStore.lookup(localIp);
        // Both or neither: a hit carrying one without the other cannot place the
        // node any better than its own report can.
        if (localHit?.continentCode && localHit?.countryCode) {
          myContinentCode = localHit.continentCode;
          myCountryCode = localHit.countryCode;
        }
        myTableRegion = localHit?.region ?? null;
      } catch (error) {
        // store unreadable = the table cannot place this node, so its self-report
        // stands and the region is unknown; selection over-includes and the
        // installer arbitrates
      }
      const myLocation = { continentCode: myContinentCode, countryCode: myCountryCode, region: myTableRegion };
      survivors.afterNodePin = globalAppNamesLocation.length;
      stages.push(['afterNodePin', nameSet()]);
      // A loose app short of its instance count in all may also be filled from
      // outside its region, after a deferral that gives its region the first
      // chance (spawnDeferrals.outsideRegionMs); the installer still refuses a
      // location the app's deny entries exclude.
      globalAppNamesLocation = globalAppNamesLocation
        .map((app) => {
          if (placementFeasibility.nodeLocationMatchesGeolocation(myLocation, app.geolocation)) return app;
          if (app.mode === geolocationMode.GeolocationMode.LOOSE && app.total < app.required) return { ...app, outsideRegion: true };
          return null;
        })
        .filter(Boolean);
      survivors.afterGeolocation = globalAppNamesLocation.length;
      stages.push(['afterGeolocation', nameSet()]);
      globalAppNamesLocation = enterpriseNetwork.filterAppsByOwnership(globalAppNamesLocation, isEnterprise);
      survivors.afterOwnership = globalAppNamesLocation.length;
      stages.push(['afterOwnership', nameSet()]);

      // Drop candidates whose remaining slots are already claimed, before one is
      // picked at random. The pool counts running instances only, so an app that
      // other nodes are already installing still reads as short - and selection
      // is a lottery, so such a candidate does not merely waste its own cycle:
      // it can win the draw ahead of one this node could have installed, and the
      // node then spawns nothing for a whole pass. Counting every candidate's
      // claims costs one grouped read of a collection that holds only live
      // claims. The re-read before claiming still runs and is the authority;
      // this only spares the draw candidates it would have turned away.
      const claimsByApp = await registryManager.installingCountsByApp();
      globalAppNamesLocation = globalAppNamesLocation.filter(
        (app) => (app.outsideRegion ? app.total : app.actual) + (claimsByApp.get(app.name.toLowerCase()) ?? 0) < app.required,
      );

      appsCountAvailableToInstallOnMyNode = globalAppNamesLocation.length + appsSyncthingToBeCheckedLater.length + appsToBeCheckedLater.length;
      ({ shortDelayTime, delayTime } = enterpriseNetwork.getSpawnDelays(isEnterprise, appsCountAvailableToInstallOnMyNode));

      survivors.afterClaims = globalAppNamesLocation.length;
      stages.push(['afterClaims', nameSet()]);

      publishCandidacyChanges(stages);

      if (globalAppNamesLocation.length === 0) {
        log.info(`trySpawningGlobalApplication - No app currently to be processed (${JSON.stringify(survivors)})`);
        // A TALLY, not a stream. This is true on every pass of a fleet whose apps
        // are all at their instance count - roughly every 240ms per node under
        // the harness multiplier - and as an event it spent a ring every other
        // consumer shares, which is why nothing could afford to subscribe to it.
        // The breakdown stays in the log line above, and what CHANGED went out as
        // spawner:candidacy.
        fluxEventBus.count('spawner:noCandidates');
        return delayTime;
      }
      log.info(`trySpawningGlobalApplication - Found ${globalAppNamesLocation.length} apps that are missing instances on the network and can be selected to try to spawn on my node.`);
      let random = Math.floor(Math.random() * globalAppNamesLocation.length);
      appToRunAux = globalAppNamesLocation[random];
      const appsNamingThisNode = globalAppNamesLocation.filter((app) => nodesNameThisNode(app.nodes, localSocketAddr, myOutpoint));
      if (appsNamingThisNode.length > 0) {
        random = Math.floor(Math.random() * appsNamingThisNode.length);
        appToRunAux = appsNamingThisNode[random];
      }

      appToRun = appToRunAux.name;
      appHash = appToRunAux.hash;
      minInstances = appToRunAux.required;

      log.info(`trySpawningGlobalApplication - Application ${appToRun} selected to try to spawn. Reported as been running in ${appToRunAux.actual} instances and ${appToRunAux.required} are required.`);
      runningAppList = await registryManager.appLocation(appToRun);
      installingAppList = await registryManager.appInstallingLocation(appToRun);
      const placedIn = appToRunAux.regionCounting && !appToRunAux.outsideRegion
        ? placementFeasibility.inRegionTest(appToRunAux.geolocation) : null;
      const held = (list) => (placedIn ? list.filter((location) => placedIn(location.ip)) : list);
      if (held(runningAppList).length + held(installingAppList).length >= minInstances) {
        log.info(`trySpawningGlobalApplication - Application ${appToRun} is already spawned or being installed on ${held(runningAppList).length + held(installingAppList).length} instances it is counted against.`);
        return shortDelayTime;
      }
      const isArcane = Boolean(process.env.FLUXOS_PATH);
      if (appToRunAux.enterprise && !isArcane) {
        log.info(`trySpawningGlobalApplication - Application ${appToRun} can only install on ArcaneOS`);
        globalState.spawnErrorsLongerAppCache.set(appHash, '');
        return shortDelayTime;
      }
    }

    chosenApp = appToRun;
    attempt.forApp(appToRun);

    // Kept through a successful install, and a later removal of the app does not
    // clear it: for the rest of its twelve hours this node does not take the app
    // again, and other nodes do. That is what paces an app removed for something
    // the checks below do not repeat - a storage violation, a container that
    // cannot be recreated, a port its router will not map - which would
    // otherwise be installed and removed again on every pass. The removal of a
    // surplus copy below clears it, since the node takes that app again only
    // once the network is short of it.
    globalState.trySpawningGlobalAppCache.set(appHash, '');
    log.info(`trySpawningGlobalApplication - App ${appToRun} hash: ${appHash}`);

    // TODO: re-enable once error classification (transient vs permanent) is implemented.
    // Without classification, transient infra errors suppress healthy apps network-wide.
    const errorCount = await registryManager.countAppInstallingErrors(appHash);
    if (errorCount >= 5) {
      log.warn(`trySpawningGlobalApplication - App ${appToRun} hash ${appHash} has ${errorCount} network-wide install failures (not blocking)`);
      fluxEventBus.publish('spawner:networkErrorSkip', { appName: appToRun, hash: appHash, errorCount });
    }

    runningAppList = await registryManager.appLocation(appToRun);

    // check if app not running on this device
    if (runningAppList.find((document) => document.ip.includes(localIp))) {
      log.info(`trySpawningGlobalApplication - Application ${appToRun} is reported as already running on this Flux IP`);
      return delayTime;
    }
    if (installingAppList.find((document) => document.ip.includes(localIp))) {
      log.info(`trySpawningGlobalApplication - Application ${appToRun} is reported as already being installed on this Flux IP`);
      return delayTime;
    }

    // get app specifications
    const appSpecifications = await registryManager.getApplicationGlobalSpecifications(appToRun);
    if (!appSpecifications) {
      throw new Error(`trySpawningGlobalApplication - Specifications for application ${appToRun} were not found!`);
    }

    // The copies this install is counted against (placementRule): those its region
    // holds, for an app whose copies leave by the count in its region; every copy
    // otherwise, and for a loose app this node takes outside its region to fill a
    // gap. The instance count and the domain share read these; a reader that
    // needs every copy, such as syncthing reachability, reads the lists whole.
    const rule = await placementRule.placementRuleOf(appSpecifications);
    const admitted = await hwRequirements.geolocationAdmits(rule.readable);
    const inRegion = rule.regionCounting && !admitted.outside ? placementFeasibility.inRegionTest(rule.geolocation) : null;
    const counted = (list) => (inRegion ? list.filter((location) => inRegion(location.ip)) : list);

    // eslint-disable-next-line no-restricted-syntax
    const dbopen = dbHelper.databaseConnection();
    // eslint-disable-next-line global-require
    const { localAppsInformation } = require('../utils/appConstants');
    const appsDatabase = dbopen.db(config.database.appslocal.database);
    const appsQuery = {}; // all
    const appsProjection = {
      projection: {
        _id: 0,
        name: 1,
        version: 1,
        repotag: 1,
        compose: 1,
      },
    };
    const apps = await dbHelper.findInDatabase(appsDatabase, localAppsInformation, appsQuery, appsProjection);
    const appExists = apps.find((app) => app.name === appSpecifications.name);
    if (appExists) { // double checked in installation process.
      log.info(`trySpawningGlobalApplication - Application ${appSpecifications.name} is already installed`);
      return shortDelayTime;
    }

    // A synced app runs on this node asking its partners who holds what. A node
    // whose calls to other nodes are redirected cannot ask: it reads every
    // partner as unknown and never promotes, so a new app it was chosen to seed
    // would wait on it for good. It keeps hosting everything else.
    if (outboundPathService.isRedirected() && isSyncedApp(appSpecifications)) {
      log.warn(`trySpawningGlobalApplication - ${appSpecifications.name} keeps a synced volume, and this node's calls to other nodes are redirected. Not taking it.`);
      fluxEventBus.publish('spawner:deferred', {
        appName: appSpecifications.name,
        reason: 'outbound_redirected',
        delayMs: shortDelayTime,
      });
      return shortDelayTime;
    }

    // Needed by the public availability check below.
    const appPorts = appUtilities.getAppPorts(appSpecifications);

    // verify app compliance
    //
    // Cached as an app-level failure without qualification, because by here it can only be
    // one. This pass ended above unless the blocklist read, so a compliance check that fails
    // has read it and found this app in it - a fact about the app, and durable. Holding the
    // policy would not have been enough to say that: the list can be unreadable on a node
    // whose policy is confirmed and current, and the pass refusing on that is what leaves
    // only the app's own failure to reach here.
    await imageManager.checkApplicationImagesCompliance(appSpecifications).catch((error) => {
      globalState.spawnErrorsLongerAppCache.set(appHash, '');
      throw error;
    });

    // Refused before taking on new work, and only here. An application this node
    // cannot read contributes nothing to the totals the check below subtracts
    // from its capacity, so the space it believes is free includes space already
    // spoken for and this node would over-commit. The same refusal on the
    // maintenance paths would be wrong: a redeploy of an app already counted adds
    // nothing, and one unreadable application would freeze every other one on the
    // node. Named, because a node that quietly stops accepting work is a long
    // afternoon for whoever has to find out why.
    const unaccounted = resourceQueryService.unaccountedApps(await resourceQueryService.appsResources());
    if (unaccounted.length) {
      log.error(`trySpawningGlobalApplication - cannot account for what this node has committed: ${unaccounted.join(', ')} could not be read. Not taking on more.`);
      return shortDelayTime;
    }

    // verify requirements
    await hwRequirements.checkAppRequirements(appSpecifications);
    // enterprise network nodes: reserve >4 vCores of burst headroom (automatic CPU burst)
    if (isEnterprise) {
      await hwRequirements.checkAppCpuBurstHeadroom(appSpecifications);
    }

    // ensure ports unused
    // Get apps running specifically on this IP
    const appsRunningAtOurIp = await registryManager.getRunningAppIpList(localIp);
    const runningAppsNames = appsRunningAtOurIp.map((app) => app.name);

    await portManager.ensureApplicationPortsNotUsed(appSpecifications, runningAppsNames);

    // double check if app is installed on the number of instances requested
    runningAppList = await registryManager.appLocation(appToRun);
    installingAppList = await registryManager.appInstallingLocation(appToRun);
    if (counted(runningAppList).length + counted(installingAppList).length >= minInstances) {
      // KEPT when the running copies alone meet the count, CLEARED when the
      // claims were needed to reach it.
      //
      // A running copy is a durable fact and caching it is the point of the
      // cache - the app is covered, and re-deciding that every pass is waste.
      // A claim is not: it is withdrawn as soon as its node finds the share
      // already filled, seconds later and by design, because the share is
      // checked after the claim goes out. Cached on a count that needed those
      // claims, this node remembers "covered" for the cache's twelve hours and
      // never reconsiders, so an app that falls back below its instance count
      // waits out the day on every node that glanced inside that window.
      //
      // Clearing unconditionally is the other way to be wrong: an app whose
      // count is genuinely met would re-enter the candidate pool on every pass
      // and be declined again forever, never cached because it was never
      // installed.
      if (counted(runningAppList).length < minInstances) {
        globalState.trySpawningGlobalAppCache.delete(appHash);
      } else {
        globalState.trySpawningGlobalAppCache.set(appHash, APP_COVERED);
      }
      log.info(`trySpawningGlobalApplication - Application ${appToRun} is already spawned or being installed on ${counted(runningAppList).length + counted(installingAppList).length} instances it is counted against.`);
      return shortDelayTime;
    }

    // A mis-flagged mount is not a synced app, and the same-IP-range placement
    // caution below must not apply to it.
    const syncthingApp = isSyncedApp(appSpecifications);

    // An owner who names exactly as many nodes as instances has assigned the
    // placement, and the diversity share does not second-guess it. A longer
    // list is a candidate pool - `nodes` may carry up to 120 entries against
    // an instance count as low as one - so the share still governs, computed
    // over that pool (placementFeasibility restricts its candidate set to it).
    // The bypass applies only when THIS node is named: a v8+ app spawning on
    // an off-list node is subject to the share either way.
    let ownerNamedThisNode = false;
    if (syncthingApp) {
      const pinList = appSpecifications.nodes ?? [];
      ownerNamedThisNode = pinList.length > 0 && pinList.length <= minInstances
        && await placementFeasibility.specNamesThisNode(appSpecifications, localSocketAddr);
    }

    // A synced app may only be refused when a better-placed candidate provably
    // exists: this domain is refused once it holds its share of the instances,
    // computed over the app's eligible candidate set - never refused outright.
    let placementShare = null;
    let placementDomainOf = null;
    let myDomain = null;
    if (syncthingApp && !ownerNamedThisNode && shareDeferralServed) {
      log.info(`trySpawningGlobalApplication - Application ${appToRun} uses syncthing and is back from its domain-share deferral, the share no longer applies`);
    }
    if (syncthingApp && !ownerNamedThisNode && !shareDeferralServed) {
      // placementComputation refuses a geo-restricted question while the location
      // table is still loading, because answering it over the whole network would
      // advise on numbers that mean nothing. That refusal is addressed to the HTTP
      // caller; reaching the catch below instead would read as a pre-install error
      // and park this app for six hours over a table that is seconds from ready.
      let computation;
      try {
        computation = await placementFeasibility.placementComputation(appSpecifications, minInstances);
      } catch (error) {
        if (error.statusCode !== 503) throw error;
        log.info(`trySpawningGlobalApplication - ${appSpecifications.name} deferred: ${error.message}`);
        return shortDelayTime;
      }
      placementShare = computation.feasibility;
      placementDomainOf = computation.domainOf;
      myDomain = placementDomainOf(localIp);
      // No `placeable` gate here, deliberately. This node reached the placement
      // check having passed its own geolocation filter, so it is itself an
      // eligible candidate - a table that resolves zero candidates network-wide
      // is contradicting the node's own location rather than proving the app
      // unplaceable, and refusing on that would strand the app everywhere.
      // Install-time geolocation checks remain authoritative.
      const heldInMine = await placementFeasibility.countHeldInDomain(counted(runningAppList), myDomain, placementDomainOf)
        + await placementFeasibility.countHeldInDomain(counted(installingAppList), myDomain, placementDomainOf);
      if (heldInMine >= placementShare.maxPerDomain) {
        // A deferral, not a refusal. The share is computed over every node the
        // geolocation admits, with no regard for whether those nodes have room
        // or take apps at all, so the better-placed candidate it assumes may not
        // exist in practice: the other domains can be full, and the refusal also
        // left the hash in the twelve-hour spawn cache. Seen in production: synced
        // apps pinned to Minnesota and to Missouri sat at 1 of 2, with 41 of 50
        // and 105 of 122 of those states' nodes in the running copy's own domain.
        //
        // So this node steps aside for longer than any spawn deferral a node in
        // another domain may be sitting out, and if the app is still short when
        // it comes back (the instance count is re-checked above, before this), a
        // second copy in this domain beats no second copy.
        const deferral = config.fluxapps.spawnDeferrals.domainShareMs;
        const delayMs = appSpecifications.enterprise ? deferral.enterprise : deferral.standard;
        log.info(`trySpawningGlobalApplication - Application ${appToRun} uses syncthing and fault domain ${myDomain} already holds ${heldInMine} of its ${placementShare.maxPerDomain}-instance share (${placementShare.domainCount} eligible domains), `
          + `will check in around ${Math.round(delayMs / 60000)}m if instances are still missing`);
        globalState.appsToBeCheckedLater.push({
          timeToCheck: Date.now() + delayMs,
          appName: appToRun,
          hash: appHash,
          required: minInstances,
          reason: 'domain_share',
        });
        globalState.trySpawningGlobalAppCache.delete(appHash);
        fluxEventBus.publish('spawner:deferred', { appName: appToRun, reason: 'domain_share', delayMs });
        return shortDelayTime;
      }
    }

    if (syncthingApp) {
      if (!appFromAppsToBeCheckedLater && !appFromAppsSyncthingToBeCheckedLater && runningAppList.length < 6) {
        // check if there are connectivity to all nodes
        // eslint-disable-next-line no-restricted-syntax
        for (const node of runningAppList) {
          const ip = extractIp(node.ip);
          const port = extractPort(node.ip);
          // eslint-disable-next-line no-await-in-loop
          const isOpen = await fluxNetworkHelper.isPortOpen(ip, port);
          if (!isOpen) {
            log.info(`trySpawningGlobalApplication - Application ${appToRun} uses syncthing and instance running on ${ip}:${port} is not reachable, possible conenctivity issue, will be installed in 27m if remaining missing instances`);
            const appToCheck = {
              timeToCheck: Date.now() + 0.45 * 60 * 60 * 1000,
              appName: appToRun,
              hash: appHash,
              required: minInstances,
            };
            globalState.appsSyncthingToBeCheckedLater.push(appToCheck);
            globalState.trySpawningGlobalAppCache.delete(appHash);
            return shortDelayTime;
          }
        }
        // eslint-disable-next-line no-restricted-syntax
        for (const node of installingAppList) {
          const ip = extractIp(node.ip);
          const port = extractPort(node.ip);
          // eslint-disable-next-line no-await-in-loop
          const isOpen = await fluxNetworkHelper.isPortOpen(ip, port);
          if (!isOpen) {
            log.info(`trySpawningGlobalApplication - Application ${appToRun} uses syncthing and instance being installed on ${ip}:${port} is not reachable, possible conenctivity issue, will be installed in 27m if remaining missing instances`);
            const appToCheck = {
              timeToCheck: Date.now() + 0.45 * 60 * 60 * 1000,
              appName: appToRun,
              hash: appHash,
              required: minInstances,
            };
            globalState.appsSyncthingToBeCheckedLater.push(appToCheck);
            globalState.trySpawningGlobalAppCache.delete(appHash);
            return shortDelayTime;
          }
        }
      }
    }

    // A node not named by a pinned spec never reaches here: the selection filter above
    // is strict, so the app is excluded before anything can defer on it.

    if (!isEnterprise && !appFromAppsToBeCheckedLater && !appFromAppsSyncthingToBeCheckedLater) {
      const tier = await generalService.nodeTier();
      const appHWrequirements = hwRequirements.totalAppHWRequirements(appSpecifications, tier);
      let delay = false;
      if (appToRunAux?.outsideRegion) {
        // A loose app this node would take outside its region: its region has this
        // long to fill the gap first.
        const deferral = config.fluxapps.spawnDeferrals.outsideRegionMs;
        const delayMs = appToRunAux.enterprise ? deferral.enterprise : deferral.standard;
        globalState.appsToBeCheckedLater.push({
          timeToCheck: Date.now() + delayMs,
          appName: appToRun,
          hash: appHash,
          required: minInstances,
          reason: 'outside_region',
        });
        log.info(`trySpawningGlobalApplication - App ${appToRun} is outside its region here, will check in around ${Math.round(delayMs / 60000)}m if instances are still missing`);
        globalState.trySpawningGlobalAppCache.delete(appHash);
        fluxEventBus.publish('spawner:deferred', { appName: appToRun, reason: 'outside_region', delayMs });
        delay = true;
      } else if (!appSpecifications.staticip && geolocationService.isStaticIP()) {
        const deferral = config.fluxapps.spawnDeferrals.staticIpMs;
        const appToCheck = {
          timeToCheck: Date.now() + (appToRunAux.enterprise ? deferral.enterprise : deferral.standard),
          appName: appToRun,
          hash: appHash,
          required: minInstances,
        };
        const delayMs = appToRunAux.enterprise ? deferral.enterprise : deferral.standard;
        log.info(`trySpawningGlobalApplication - App ${appToRun} does not require static IP but node has static IP, will check in around ${Math.round(delayMs / 60000)}m if instances are still missing`);
        globalState.appsToBeCheckedLater.push(appToCheck);
        globalState.trySpawningGlobalAppCache.delete(appHash);
        fluxEventBus.publish('spawner:deferred', { appName: appToRun, reason: 'static_ip', delayMs });
        delay = true;
      // A datacenter node keeps its capacity for the apps that ask for it. datacenter is held
      // as a privilege on live submission only, so a spec replayed from chain can carry it.
      } else if (!appSpecifications.datacenter && geolocationService.isDataCenter()) {
        const deferral = config.fluxapps.spawnDeferrals.datacenterMs;
        const appToCheck = {
          timeToCheck: Date.now() + (appToRunAux.enterprise ? deferral.enterprise : deferral.standard),
          appName: appToRun,
          hash: appHash,
          required: minInstances,
        };
        const delayMs = appToRunAux.enterprise ? deferral.enterprise : deferral.standard;
        log.info(`trySpawningGlobalApplication - App ${appToRun} does not require datacenter but node is datacenter, will check in around ${Math.round(delayMs / 60000)}m if instances are still missing`);
        globalState.appsToBeCheckedLater.push(appToCheck);
        globalState.trySpawningGlobalAppCache.delete(appHash);
        fluxEventBus.publish('spawner:deferred', { appName: appToRun, reason: 'datacenter', delayMs });
        delay = true;
      } else if (appToRunAux.nodes.length > 0 && nodesNameThisNode(appToRunAux.nodes, localSocketAddr, myOutpoint)) {
        log.info(`trySpawningGlobalApplication - App ${appToRun} specs have this node as target ip`);
      } else if (appToRunAux.nodes.length === 0 && tier === 'bamf' && appHWrequirements.cpu < 3 && appHWrequirements.ram < 6000 && appHWrequirements.hdd < 150) {
        const deferral = config.fluxapps.spawnDeferrals.capacityGap.largeMs;
        const appToCheck = {
          timeToCheck: Date.now() + (appToRunAux.enterprise ? deferral.enterprise : deferral.standard),
          appName: appToRun,
          hash: appHash,
          required: minInstances,
        };
        const delayMs = appToRunAux.enterprise ? deferral.enterprise : deferral.standard;
        log.info(`trySpawningGlobalApplication - App ${appToRun} specs are from cumulus, will check in around ${Math.round(delayMs / 60000)}m if instances are still missing`);
        globalState.appsToBeCheckedLater.push(appToCheck);
        globalState.trySpawningGlobalAppCache.delete(appHash);
        fluxEventBus.publish('spawner:deferred', { appName: appToRun, reason: 'capacity_gap_large', delayMs });
        delay = true;
      } else if (appToRunAux.nodes.length === 0 && tier === 'bamf' && appHWrequirements.cpu < 7 && appHWrequirements.ram < 29000 && appHWrequirements.hdd < 370) {
        const deferral = config.fluxapps.spawnDeferrals.capacityGap.mediumMs;
        const appToCheck = {
          timeToCheck: Date.now() + (appToRunAux.enterprise ? deferral.enterprise : deferral.standard),
          appName: appToRun,
          hash: appHash,
          required: minInstances,
        };
        const delayMs = appToRunAux.enterprise ? deferral.enterprise : deferral.standard;
        log.info(`trySpawningGlobalApplication - App ${appToRun} specs are from nimbus, will check in around ${Math.round(delayMs / 60000)}m if instances are still missing`);
        globalState.appsToBeCheckedLater.push(appToCheck);
        globalState.trySpawningGlobalAppCache.delete(appHash);
        fluxEventBus.publish('spawner:deferred', { appName: appToRun, reason: 'capacity_gap_medium', delayMs });
        delay = true;
      } else if (appToRunAux.nodes.length === 0 && tier === 'super' && appHWrequirements.cpu < 3 && appHWrequirements.ram < 6000 && appHWrequirements.hdd < 150) {
        const deferral = config.fluxapps.spawnDeferrals.capacityGap.smallMs;
        const appToCheck = {
          timeToCheck: Date.now() + (appToRunAux.enterprise ? deferral.enterprise : deferral.standard),
          appName: appToRun,
          hash: appHash,
          required: minInstances,
        };
        const delayMs = appToRunAux.enterprise ? deferral.enterprise : deferral.standard;
        log.info(`trySpawningGlobalApplication - App ${appToRun} specs are from cumulus, will check in around ${Math.round(delayMs / 60000)}m if instances are still missing`);
        globalState.appsToBeCheckedLater.push(appToCheck);
        globalState.trySpawningGlobalAppCache.delete(appHash);
        fluxEventBus.publish('spawner:deferred', { appName: appToRun, reason: 'capacity_gap_small', delayMs });
        delay = true;
      }
      if (delay) {
        return shortDelayTime;
      }
    }

    // ToDo: Move this to global
    const architecture = await systemIntegration.systemArchitecture();

    // TODO evaluate later to move to more broad check as image can be shared among multiple apps
    const compositedSpecification = appSpecifications.compose || [appSpecifications]; // use compose array if v4+ OR if not defined its <= 3 do an array of appSpecs.

    // eslint-disable-next-line no-restricted-syntax
    for (const componentToInstall of compositedSpecification) {
      // check repotag is available for download
      // eslint-disable-next-line no-await-in-loop
      await imageManager.verifyRepository(componentToInstall.repotag, {
        repoauth: componentToInstall.repoauth,
        specVersion: appSpecifications.version,
        architecture,
        appName: appSpecifications.name,
      }).catch((error) => {
        // imageManager already handles error classification and caching with intelligent TTLs (1h-7d)
        // Add to spawn cache with 1-hour TTL to allow retry sooner than default 12h
        // This lets temporary Docker Hub issues (network, rate limit) be retried faster
        log.warn(`trySpawningGlobalApplication - Docker Hub verification failed for ${appToRun}: ${error.message}`);
        globalState.trySpawningGlobalAppCache.set(appHash, '', { ttl: FluxCacheManager.oneHour });
        throw error;
      });
    }

    // triple check if app is installed on the number of instances requested
    runningAppList = await registryManager.appLocation(appToRun);
    installingAppList = await registryManager.appInstallingLocation(appToRun);
    if (counted(runningAppList).length + counted(installingAppList).length >= minInstances) {
      // KEPT when the running copies alone meet the count, CLEARED when the
      // claims were needed to reach it.
      //
      // A running copy is a durable fact and caching it is the point of the
      // cache - the app is covered, and re-deciding that every pass is waste.
      // A claim is not: it is withdrawn as soon as its node finds the share
      // already filled, seconds later and by design, because the share is
      // checked after the claim goes out. Cached on a count that needed those
      // claims, this node remembers "covered" for the cache's twelve hours and
      // never reconsiders, so an app that falls back below its instance count
      // waits out the day on every node that glanced inside that window.
      //
      // Clearing unconditionally is the other way to be wrong: an app whose
      // count is genuinely met would re-enter the candidate pool on every pass
      // and be declined again forever, never cached because it was never
      // installed.
      if (counted(runningAppList).length < minInstances) {
        globalState.trySpawningGlobalAppCache.delete(appHash);
      } else {
        globalState.trySpawningGlobalAppCache.set(appHash, APP_COVERED);
      }
      log.info(`trySpawningGlobalApplication - Application ${appToRun} is already spawned or being installed on ${counted(runningAppList).length + counted(installingAppList).length} instances it is counted against.`);
      return shortDelayTime;
    }

    // ensureApplicationPortsNotUsed reads a sibling's ports from the
    // specifications the network broadcasts, so it sees only what has been
    // reported as RUNNING. A sibling that has installed an application and not
    // started it, or is still installing it, appears nowhere in that list and
    // holds the router's forward regardless. Ask the other Flux nodes at this
    // address directly: after the local checks, because this is a request to
    // each of them, and before the claim and the port test, so a refusal leaves
    // no claim to withdraw, no firewall rule and no port mapping to unwind.
    //
    // Not because an enterprise application hides its ports. It seals them, and
    // a node running ArcaneOS opens them - assignedPortsGlobalApps decrypts. On
    // a node that is not running ArcaneOS it cannot, and there this ask is the
    // only thing that sees a sealed neighbour's ports at all.
    //
    // Answered rather than raised, and handled exactly as an unreachable port is
    // below: this node cannot host this app, which is an ordinary answer and not
    // a fault. What separates the two is how it is told, not what it costs the
    // app: raised, this is an error with a stack trace and no event; answered,
    // it is one line and a deferral the fleet can observe. The app holds the
    // entry every selection takes in the spawn cache either way - it was filed
    // at selection, and the catch below adds nothing for a hash already there -
    // so this node stops considering it until that expires, which is right,
    // because nothing changes here until the sibling gives the port up.
    const sibling = await portManager.siblingHoldingPort(appPorts, localSocketAddr);
    if (sibling) {
      log.error(`trySpawningGlobalApplication - ${appSpecifications.name} port ${sibling.port} is held by the Flux node at ${sibling.address}, which shares this public address. Installation aborted.`);
      // A deferral, published as one: this stands the node down and returns
      // shortDelayTime exactly as the deferrals above it do, so it belongs in
      // that vocabulary rather than in an event of its own.
      fluxEventBus.publish('spawner:deferred', {
        appName: appSpecifications.name,
        reason: 'sibling_holds_port',
        delayMs: shortDelayTime,
        port: sibling.port,
        address: sibling.address,
      });
      return shortDelayTime;
    }

    // Retract this node's installing claim, network-wide. A silent back-out
    // leaves the fluxappinstalling broadcast alive for its full TTL, and that
    // ghost keeps counting against instance totals and domain shares - and can
    // even win the cold-start seed election - for up to 15 minutes. On a small
    // eligible pool (a pinned org or region) one collision round of ghosts
    // stalls the whole domain for that window, so every withdrawal must say so.
    //
    // The retraction is a version 2 fluxappinstalling: the claim's own message,
    // withdrawing the claim. NOT an installing error - that means an install was
    // attempted and failed, it is counted and acted on as such, and a node
    // standing aside has attempted nothing. Counting these would make the apps
    // most in demand, whose races have the most losers, look the most broken.
    //
    // A node that does not know version 2 rejects the message whole, so it
    // neither acts on it nor refreshes the claim's clock: the claim expires on
    // its own, exactly as it did before any of this existed.
    // Standing aside costs no eligibility. A node that reconsiders this app while
    // the winner is still installing is turned away by the guards above - they
    // count claims as well as running instances - so it never re-claims and
    // nothing loops. And when the app IS short again because a holder died, a
    // node that once lost the race is exactly the one that should take it.
    const withdrawInstallingClaim = async (reason) => {
      log.info(`trySpawningGlobalApplication - withdrawing installing claim for ${appToRun}: ${reason}`);
      try {
        const withdrawal = {
          type: 'fluxappinstalling',
          version: 2,
          name: appSpecifications.name,
          ip: localSocketAddr,
          broadcastedAt: Date.now(),
          withdrawn: true,
        };
        await messageStore.storeAppInstallingMessage(withdrawal);
        // eslint-disable-next-line global-require
        const fluxCommMessagesSenderLib = require('../fluxCommunicationMessagesSender');
        // Recorded before it is sent, as a claim is: a peer syncing from this node
        // learns the claim is withdrawn.
        const signedWithdrawal = await fluxCommMessagesSenderLib.signBroadcast(withdrawal);
        if (signedWithdrawal) {
          await messageStore.storeSignedAppInstallingBroadcast(signedWithdrawal.message);
          await fluxCommMessagesSenderLib.sendToAll(signedWithdrawal.serialised);
        }
      } catch (error) {
        // best effort - the installing TTL remains the backstop
        log.warn(`trySpawningGlobalApplication - could not retract installing claim for ${appToRun}: ${error.message}`);
      }
    };

    // an application was selected and checked that it can run on this node. try to install and run it locally
    // lets broadcast to the network the app is going to be installed on this node, so we don't get lot's of intances installed when it's not needed
    let broadcastedAt = Date.now();
    const newAppInstallingMessage = {
      type: 'fluxappinstalling',
      version: 1,
      name: appSpecifications.name,
      ip: localSocketAddr,
      broadcastedAt,
    };

    // store it in local database first
    withdrawClaim = withdrawInstallingClaim;
    await registryManager.storeAppInstallingMessage(newAppInstallingMessage);
    // The signed claim is recorded before it is sent, where the claims this node
    // received are: a peer that links while it is being sent, or later, is
    // given it by the state sync its link starts.
    // eslint-disable-next-line global-require
    const fluxCommMessagesSender = require('../fluxCommunicationMessagesSender');
    const signedClaim = await fluxCommMessagesSender.signBroadcast(newAppInstallingMessage);
    if (signedClaim) {
      await messageStore.storeSignedAppInstallingBroadcast(signedClaim.message);
      await fluxCommMessagesSender.sendToAll(signedClaim.serialised);
    }

    await attempt.sleep(collisionWaitMs); // give it 1.5m so messages are propagated on the network

    // double check if app is installed in more of the instances requested
    runningAppList = await registryManager.appLocation(appToRun);
    installingAppList = await registryManager.appInstallingLocation(appToRun);
    if (counted(runningAppList).length + counted(installingAppList).length > minInstances) {
      installingAppList = counted(installingAppList);
      installingAppList.sort(compareInstallingClaims);
      log.info(`trySpawningGlobalApplication - Application ${appToRun} contended: ${counted(runningAppList).length} running, claims after wait: ${describeRanking(installingAppList, 'broadcastedAt')}`);
      broadcastedAt = Date.now();
      const index = installingAppList.findIndex((x) => socketAddressesMatch(x.ip, localSocketAddr));
      if (counted(runningAppList).length + index + 1 > minInstances) {
        log.info(`trySpawningGlobalApplication - Application ${appToRun} is already spawned or being installed on ${counted(runningAppList).length + installingAppList.length} instances, my instance is number ${counted(runningAppList).length + index + 1}`);
        await withdrawInstallingClaim('instance count filled by earlier claimants');
        globalState.trySpawningGlobalAppCache.delete(appHash);
        return shortDelayTime;
      }
    }

    if (syncthingApp && !ownerNamedThisNode && placementShare) {
      // Re-check the domain share against the propagated lists, keyed by the
      // same computation that produced the share - a fresher view of the
      // network would move nodes between domains the share was never computed
      // for. Running instances consume the share outright; among simultaneous
      // installing claimants the earliest broadcasts win the remainder - the
      // generalisation of the old oldest-wins resolver to shares above one.
      const runningInMine = await placementFeasibility.countHeldInDomain(counted(runningAppList), myDomain, placementDomainOf);
      const remainingShare = placementShare.maxPerDomain - runningInMine;
      if (remainingShare <= 0) {
        log.info(`trySpawningGlobalApplication - Application ${appToRun} uses syncthing and fault domain ${myDomain} already runs ${runningInMine} of its ${placementShare.maxPerDomain}-instance share`);
        await withdrawInstallingClaim('domain share held by running instances');
        globalState.trySpawningGlobalAppCache.delete(appHash);
        return shortDelayTime;
      }
      const claimantsInMine = counted(installingAppList)
        .filter((location) => placementDomainOf(location.ip) === myDomain)
        .sort(compareInstallingClaims);
      const myIndex = claimantsInMine.findIndex((location) => socketAddressesMatch(location.ip, localSocketAddr));
      const claimantsAhead = myIndex === -1 ? claimantsInMine.length : myIndex;
      if (claimantsAhead >= remainingShare) {
        log.info(`trySpawningGlobalApplication - Application ${appToRun} uses syncthing and ${claimantsAhead} earlier claimants in fault domain ${myDomain} fill its remaining share of ${remainingShare} (claims: ${describeRanking(claimantsInMine, 'broadcastedAt')})`);
        await withdrawInstallingClaim('domain share filled by earlier claimants');
        globalState.trySpawningGlobalAppCache.delete(appHash);
        return shortDelayTime;
      }
      if (claimantsInMine.length > 1) {
        log.info(`trySpawningGlobalApplication - Application ${appToRun} uses syncthing, this node is claim ${claimantsAhead + 1} of ${remainingShare} remaining in fault domain ${myDomain}, continuing (claims: ${describeRanking(claimantsInMine, 'broadcastedAt')})`);
      }
    }

    // The dearest check, so the last: it maps the app's ports on the router and has
    // a peer read them, and the install keeps the mappings it makes.
    testedPorts = { ports: appPorts, appName: appSpecifications.name, holder: {} };
    const portVerdict = await portManager.checkInstallingAppPortAvailable(appPorts, appSpecifications.name, { holder: testedPorts.holder });
    if (portVerdict.ok === false && portVerdict.reason === 'portClaimed') {
      log.info(`trySpawningGlobalApplication - port ${portVerdict.port} of ${appSpecifications.name} is held by another installation on this node`);
      await withdrawInstallingClaim('port claimed');
      fluxEventBus.publish('spawner:deferred', {
        appName: appSpecifications.name,
        reason: 'port_claimed',
        port: portVerdict.port,
        delayMs: shortDelayTime,
      });
      return shortDelayTime;
    }
    if (portVerdict.ok === false) {
      log.error(`trySpawningGlobalApplication - Some of application ports of ${appSpecifications.name} are not available publicly. Installation aborted.`);
      await withdrawInstallingClaim('ports not available');
      // The cause lives in portManager, which says which port and which peers;
      // this says the spawner deferred, and on which of its verdicts.
      fluxEventBus.publish('spawner:deferred', {
        appName: appSpecifications.name,
        reason: 'ports_not_available',
        portVerdict: portVerdict.reason,
        ...(portVerdict.error && { portError: portVerdict.error }),
        delayMs: shortDelayTime,
      });
      return shortDelayTime;
    }

    // install the app
    let registerOk = false;
    // The installer still signals some failures by throwing, and only the reason
    // it throws with says WHICH check refused - a port already held by another
    // app is raised that way, and reporting the failure without it leaves a suite
    // unable to tell a refusal from an app that was simply never selected. What
    // it no longer does is collapse "I touched nothing" and "I tore the app down"
    // into one false: the outcome says which.
    let installError = null;
    try {
      // A placement this node does not hold yet, so a failed install retracts the
      // claim rather than keeping it. An app another operation holds is refused,
      // never waited for: the spawner goes on to its next app. Started under the
      // spawner's lock, held until the node records the app: a stop that came
      // first installs nothing, and one that comes later finds the app among the
      // node's apps.
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SPAWNER_BEFORE_INSTALL, appToRun);
      const letGo = attempt.holdForInstall();
      try {
        const outcome = await appInstaller.registerAppLocally(appSpecifications, null, null, true, { wait: false, onRecorded: letGo }); // can throw
        registerOk = outcome === InstallOutcome.INSTALLED;
        if (!registerOk) installError = `installer ${outcome}`;
      } finally {
        letGo();
      }
    } catch (error) {
      if (error instanceof spawnerControl.SpawnerStopped) throw error;
      log.error(error);
      installError = error.message ?? String(error);
      registerOk = false;
    }
    withdrawClaim = null;
    installed = registerOk;
    if (!registerOk) {
      log.info(`trySpawningGlobalApplication - Install failed for ${appToRun}, adding to local error cache`);
      globalState.spawnErrorsLongerAppCache.set(appHash, '');
      fluxEventBus.publish('spawner:installFailed', { appName: appToRun, hash: appHash, error: installError });
      return shortDelayTime;
    }

    await attempt.sleep(1 * 60 * 1000); // await 1 minute to give time for messages to be propagated on the network
    // double check if app is installed in more of the instances requested
    runningAppList = counted(await registryManager.appLocation(appToRun));
    if (runningAppList.length > minInstances) {
      runningAppList.sort(compareInstanceSeniority);
      const index = runningAppList.findIndex((x) => socketAddressesMatch(x.ip, localSocketAddr));
      log.info(`trySpawningGlobalApplication - Application ${appToRun} is already spawned on ${runningAppList.length} instances, my instance is number ${index + 1} (instances: ${describeRanking(runningAppList, 'runningSince')})`);
      if (index + 1 > minInstances) {
        log.info(`trySpawningGlobalApplication - Application ${appToRun} is going to be removed as already passed the instances required.`);
        log.warn(`REMOVAL REASON: Exceeded required instances - ${appSpecifications.name} already has sufficient instances, removing local installation (appSpawner)`);
        globalState.trySpawningGlobalAppCache.delete(appHash);
        // Call appUninstaller.removeAppLocally directly (initialized via initialize())
        // This needs getGlobalState and stopAppMonitoring callbacks which we don't have here
        // Since we're removing an app that shouldn't be running, we use basic parameters
        appUninstaller.removeAppLocally(appSpecifications.name, null, true, null, true).catch((error) => log.error(error));
      }
    }

    log.info('trySpawningGlobalApplication - Reinitiating possible app installation');
    return isEnterprise ? 0 : delayTime;
  } catch (error) {
    // Stopped: readiness was lost, the node is moving, or the app was installed
    // by another route. What this attempt decided no longer holds, so it withdraws
    // its claim and is not held against the app; an app it installed keeps its mark.
    if (error instanceof spawnerControl.SpawnerStopped) {
      log.info(`trySpawningGlobalApplication - the spawner was stopped; this attempt${chosenApp ? ` for ${chosenApp}` : ''} ends`);
      if (appHash && !installed) globalState.trySpawningGlobalAppCache.delete(appHash);
      if (withdrawClaim) await withdrawClaim('the spawner was stopped');
      fluxEventBus.publish('spawner:attemptStopped', { appName: chosenApp, installed });
      return 0;
    }
    log.error(error);
    // A database that did not answer says nothing about the app: the next pass
    // tries it again.
    if (appHash && dbHelper.isDatabaseError(error)) {
      globalState.trySpawningGlobalAppCache.delete(appHash);
      return shortDelayTime || 5 * 60 * 1000;
    }
    if (appHash && !globalState.spawnErrorsLongerAppCache.has(appHash) && !globalState.trySpawningGlobalAppCache.has(appHash)) {
      log.info(`trySpawningGlobalApplication - Adding app hash ${appHash} to trySpawningGlobalAppCache due to pre-install error`);
      globalState.trySpawningGlobalAppCache.set(appHash, '', { ttl: FluxCacheManager.oneHour * 6 });
    }
    return shortDelayTime || 5 * 60 * 1000;
  } finally {
    attempt.end();
    if (testedPorts) {
      await portManager.releaseTestedPorts(testedPorts.ports, testedPorts.appName, testedPorts.holder)
        .catch((error) => log.error(error));
    }
  }
}

module.exports = {
  initialize,
  trySpawningGlobalApplication,
};
