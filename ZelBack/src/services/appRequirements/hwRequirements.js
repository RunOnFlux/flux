const os = require('os');
const config = require('config');
const generalService = require('../generalService');
const geolocationService = require('../geolocationService');
const serviceHelper = require('../serviceHelper');
const networkClassifier = require('../utils/networkClassifier');
const ipLocationStore = require('../appPlacement/ipLocationStore');
const geolocationRule = require('../appPlacement/geolocationRule');
const benchmarkService = require('../benchmarkService');
const fluxNetworkHelper = require('../fluxNetworkHelper');

const { collateralOutpoint, nodesNameThisNode } = require('../utils/nodePinning');
const { extractIp } = require('../utils/socketAddressUtils');
const log = require('../../lib/log');
const admissionControl = require('../utils/admissionControl');
const geolocationMode = require('../appPlacement/geolocationMode');

// Node specifications (shared state)
const nodeSpecs = {
  cpuCores: 0,
  ram: 0,
  ssdStorage: 0,
};

/**
 * To get node specifications (CPUs, RAM and SSD).
 */
async function getNodeSpecs() {
  try {
    if (nodeSpecs.cpuCores === 0) {
      nodeSpecs.cpuCores = os.cpus().length;
    }
    if (nodeSpecs.ram === 0) {
      nodeSpecs.ram = os.totalmem() / 1024 / 1024;
    }
    if (nodeSpecs.ssdStorage === 0) {
      // get my external IP and check that it is longer than 5 in length.
      const benchmarkResponse = await benchmarkService.getBenchmarks();
      if (benchmarkResponse.status === 'success') {
        const benchmarkResponseData = benchmarkResponse.data;
        log.info(`Gathered ssdstorage ${benchmarkResponseData.ssd}`);
        nodeSpecs.ssdStorage = benchmarkResponseData.ssd;
      } else {
        throw new Error('Error getting ssdstorage from benchmarks');
      }
    }
  } catch (error) {
    log.error(error);
  }
  return nodeSpecs;
}

/**
 * Created for testing purposes
 *
 * @param {number} cores
 * @param {number} ram
 * @param {number} ssdStorage
 */
function setNodeSpecs(cores, ram, ssdStorage) {
  nodeSpecs.cpuCores = cores;
  nodeSpecs.ram = ram;
  nodeSpecs.ssdStorage = ssdStorage;
}

/**
 * Created for testing purposes
 *
 * @returns {object} Node specifications object
 */
function returnNodeSpecs() {
  return nodeSpecs;
}

/**
 * To return total app hardware requirements (CPU, RAM and HDD).
 * @param {object} appSpecifications App specifications.
 * @param {string} myNodeTier Node tier.
 * @returns {object} Values for CPU, RAM and HDD.
 */
function totalAppHWRequirements(appSpecifications, myNodeTier) {
  let cpu = 0;
  let ram = 0;
  let hdd = 0;

  const hddTier = `hdd${myNodeTier}`;
  const ramTier = `ram${myNodeTier}`;
  const cpuTier = `cpu${myNodeTier}`;

  if (appSpecifications.version <= 3) {
    if (appSpecifications.tiered) {
      cpu = appSpecifications[cpuTier] || appSpecifications.cpu;
      ram = appSpecifications[ramTier] || appSpecifications.ram;
      hdd = appSpecifications[hddTier] || appSpecifications.hdd;
    } else {
      // eslint-disable-next-line prefer-destructuring
      cpu = appSpecifications.cpu;
      // eslint-disable-next-line prefer-destructuring
      ram = appSpecifications.ram;
      // eslint-disable-next-line prefer-destructuring
      hdd = appSpecifications.hdd;
    }
  } else {
    appSpecifications.compose.forEach((appComponent) => {
      if (appComponent.tiered) {
        cpu += appComponent[cpuTier] || appComponent.cpu;
        ram += appComponent[ramTier] || appComponent.ram;
        hdd += appComponent[hddTier] || appComponent.hdd;
      } else {
        cpu += appComponent.cpu;
        ram += appComponent.ram;
        hdd += appComponent.hdd;
      }
    });
  }

  return { cpu, ram, hdd };
}

/**
 * What an app takes of the node: its cpu cores, ram (MB) and disk (GB), with the
 * filesystem minimum and swap each component's volume carries, and how many
 * components carry them.
 * @param {object} app App specification, decrypted.
 * @param {string|undefined} tier The node's tier; undefined counts untiered sizes.
 * @returns {{cpu: number, ram: number, hdd: number, components: number}}
 */
function appFootprint(app, tier) {
  const perVolume = config.fluxapps.hddFileSystemMinimum + config.fluxapps.defaultSwap;
  const sized = (spec) => {
    const tiered = spec.tiered && tier;
    return {
      cpu: serviceHelper.ensureNumber(tiered ? spec[`cpu${tier}`] || spec.cpu : spec.cpu) || 0,
      ram: serviceHelper.ensureNumber(tiered ? spec[`ram${tier}`] || spec.ram : spec.ram) || 0,
      hdd: (serviceHelper.ensureNumber(tiered ? spec[`hdd${tier}`] || spec.hdd : spec.hdd) || 0) + perVolume,
      components: 1,
    };
  };
  if (app.version >= 4) {
    return app.compose.map(sized).reduce((sum, each) => ({
      cpu: sum.cpu + each.cpu, ram: sum.ram + each.ram, hdd: sum.hdd + each.hdd, components: sum.components + each.components,
    }), {
      cpu: 0, ram: 0, hdd: 0, components: 0,
    });
  }
  return sized(app);
}

/**
 * Get full node geolocation string
 * @returns {Promise<string>} Full geolocation string
 */
async function nodeFullGeolocation() {
  const nodeGeo = await geolocationService.getNodeGeolocation();
  if (!nodeGeo) {
    throw new Error('Node Geolocation not set. Aborting.');
  }
  return `${nodeGeo.continentCode}_${nodeGeo.countryCode}_${nodeGeo.regionName}`;
}

/**
 * To check app requirements of staticip restrictions for a node.
 *
 * `staticip` means the node is directly connected - a public address on its own
 * interface - and has not been seen to move. Both halves are required: an app
 * asking for this needs a fixed ip:port that stays REACHABLE, and a node
 * reaching the world through a NAT port mapping promises neither, however
 * stable its upstream address is. A range-level "this is a hosting network"
 * verdict answers neither half, so it confers nothing here. The full rule, and
 * the fleet census behind it, are in geolocationService's decision table.
 * @param {object} appSpecs App specifications.
 * @returns {boolean} True if all checks passed.
 */
function checkAppStaticIpRequirements(appSpecs) {
  if (appSpecs.version >= 7 && appSpecs.staticip) {
    const isMyNodeStaticIP = geolocationService.isStaticIP();
    if (isMyNodeStaticIP !== appSpecs.staticip) {
      throw new Error(`Application ${appSpecs.name} requires static IP address to run. Aborting.`);
    }
  }
  return true;
}

/**
 * To check app requirements of datacenter restrictions for a node
 * @param {object} appSpecs App specifications.
 * @returns {boolean} True if all checks passed.
 */
function checkAppDataCenterRequirements(appSpecs) {
  if (appSpecs.version >= 8 && appSpecs.datacenter === true) {
    const isMyNodeDataCenter = geolocationService.isDataCenter();
    if (!isMyNodeDataCenter) {
      throw new Error(`Application ${appSpecs.name} requires data center node to run. Aborting.`);
    }
  }
  return true;
}

/**
 * What an app's geolocation says about this node.
 *
 * PASS: the node may run it. FAIL: something places the node outside it.
 * UNKNOWN: nothing can say either way - the node has no location at all, or the
 * spec pins a region in this node's country and the table does not know this
 * node's region.
 */
const GeoVerdict = Object.freeze({
  PASS: 'pass',
  FAIL: 'fail',
  UNKNOWN: 'unknown',
});

/**
 * What a FAIL rests on. TABLE: the published location table alone. SELF: this
 * node's own ip-api report - the location of a node the table cannot place, or
 * the region name of an entry the table's vocabulary does not resolve.
 */
const GeoSource = Object.freeze({
  TABLE: 'table',
  SELF: 'self',
});

const GEO_REASON_NOT_SET = 'Node Geolocation not set. Aborting.';
const GEO_REASON_CONTINENT = 'App specs with continents geolocation set not matching node geolocation. Aborting.';
const GEO_REASON_COUNTRY = 'App specs with countries geolocation set not matching node geolocation. Aborting.';
const GEO_REASON_FORBIDDEN = 'App specs of geolocation set is forbidden to run on node geolocation. Aborting.';
const GEO_REASON_NOT_MATCHING = 'App specs of geolocation set is not matching to run on node geolocation. Aborting.';

/**
 * Whether an app's geolocation admits this node, and what that answer rests on.
 *
 * Callers decide what a verdict costs. An install refuses anything but PASS. A
 * removal acts only on a FAIL that rests on the table, because the node's own
 * report can be wrong about where it is, and an unproven region is not a wrong
 * one.
 * @param {object} appSpecs App specifications.
 * @returns {Promise<{verdict: string, source: (string|null), reason: (string|null)}>}
 *   `verdict` is a GeoVerdict. `source` is a GeoSource for a FAIL and null
 *   otherwise. `reason` is the message an install refuses with, null on PASS.
 */
async function appGeolocationVerdict(appSpecs) {
  const pass = { verdict: GeoVerdict.PASS, source: null, reason: null };
  if (!(appSpecs.version >= 5 && appSpecs.geolocation && appSpecs.geolocation.length > 0)) {
    return pass;
  }
  const nodeGeo = await geolocationService.getNodeGeolocation();
  if (!nodeGeo) {
    return { verdict: GeoVerdict.UNKNOWN, source: null, reason: GEO_REASON_NOT_SET };
  }
  // previous geolocation specification version (a, b) [aEU, bFR]
  // current geolocation style [acEU], [acEU_CZ], [acEU_CZ_PRG], [a!cEU], [a!cEU_CZ], [a!cEU_CZ_PRG]
  const appContinent = appSpecs.geolocation.find((x) => x.startsWith('a'));
  const appCountry = appSpecs.geolocation.find((x) => x.startsWith('b'));
  const geoC = appSpecs.geolocation.filter((x) => x.startsWith('ac')); // this ensures that new specs can only run on updated nodes.
  const geoCForbidden = appSpecs.geolocation.filter((x) => x.startsWith('a!c'));

  // This node's own continent, country and region, resolved through the SAME
  // published table the candidate count reads for every other node - so the
  // two cannot disagree about where this node is.
  //
  // That matters in one direction. The count has no alternative source: it is
  // answering for thousands of nodes it cannot ask. So if this check read the
  // node's ip-api self-report instead, the two would differ wherever the table
  // and the self-report differ, and the count would exclude nodes this check
  // would have accepted - a candidate count below the instance count, and a
  // registration refused for a spec that would have deployed.
  //
  // The self-report is the fallback, for a node the table cannot place at all.
  // The count treats such a node as unprovable and includes it, so falling
  // back here can only make this check stricter than the count, which is the
  // safe direction.
  //
  // The table is asked about the address this node has now. The saved
  // geolocation describes the address it last resolved, which outlives an
  // address change for as long as its sources are down, and a table FAIL
  // removes an app. A node that cannot name its address is left to the
  // self-report, which removes nothing.
  let myContinent = nodeGeo.continentCode;
  let myCountry = nodeGeo.countryCode;
  let myTableRegion = null;
  let placedBy = GeoSource.SELF;
  try {
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    const hit = localSocketAddr ? await ipLocationStore.lookup(extractIp(localSocketAddr)) : null;
    if (hit?.countryCode && hit.continentCode) {
      myContinent = hit.continentCode;
      myCountry = hit.countryCode;
      myTableRegion = hit.region ?? null;
      placedBy = GeoSource.TABLE;
    }
  } catch (error) {
    log.warn(`appGeolocationVerdict - node location unavailable from the table: ${error.message}`);
  }
  const fail = (source, reason) => ({ verdict: GeoVerdict.FAIL, source, reason });

  const myNodeLocationContinent = myContinent;
  const myNodeLocationContCountry = `${myContinent}_${myCountry}`;
  // the region part of a legacy entry is an ip-api region NAME, which only
  // this node knows about itself - the count cannot read it for other nodes
  // and deliberately answers such entries at country granularity, so matching
  // it here can only narrow what this node accepts
  const myNodeLocationFull = `${myContinent}_${myCountry}_${nodeGeo.regionName}`;
  const myNodeLocationContinentALL = 'ALL';
  const myNodeLocationContCountryALL = `${myContinent}_ALL`;
  const myNodeLocationFullALL = `${myContinent}_${myCountry}_ALL`;
  // A region entry matches on proof only, in both directions: an allow is
  // satisfied - and a deny applies - exactly when this node's table region is
  // known and equal. An unknown region satisfies no region pin and is caught
  // by no region deny.
  //
  // The entry may name its region in either vocabulary, an ISO 3166-2 code or
  // the name ip-api uses, and the published vocabulary resolves the second to
  // the first. Whichever it is, the count resolves it the same way and both
  // sides compare against the same table region.
  const entryRegionCode = (parts) => (parts.length < 3
    ? null
    : geolocationRule.regionCodeOf(parts, ipLocationStore.regionCodeForName));
  const inMyCountry = (parts) => `${parts[0]}_${parts[1]}` === myNodeLocationContCountry;
  const matchesTableRegionEntry = (value) => {
    const parts = value.split('_');
    const code = entryRegionCode(parts);
    if (!code || !myTableRegion) return false;
    return inMyCountry(parts) && code === myTableRegion;
  };
  // This node's own ip-api region name. The count cannot read it for any other
  // node, so an entry answered this way is answered by this node alone.
  const matchesSelfReportedRegionName = (value) => value === myNodeLocationFull;
  // For an ALLOW. A region part neither vocabulary resolves is left to the
  // self-reported name, and matching it can only narrow what this node
  // accepts. An entry the vocabulary DOES resolve must not also match by
  // name: that would accept nodes the count excluded, and where the two
  // sources disagree the table is the one to believe.
  const matchesSelfReportedRegion = (value) => {
    const parts = value.split('_');
    if (parts.length >= 3 && entryRegionCode(parts)) return false;
    return value === myNodeLocationFull;
  };
  if (appContinent && !geoC.length && !geoCForbidden.length) { // backwards old style compatible. Can be removed after a month
    if (appContinent.slice(1) !== myContinent) {
      return fail(placedBy, GEO_REASON_CONTINENT);
    }
  }
  if (appCountry) {
    if (appCountry.slice(1) !== myCountry) {
      return fail(placedBy, GEO_REASON_COUNTRY);
    }
  }
  // A DENY takes either source, and this is the one place the self-reported
  // name still counts for an entry the vocabulary resolves. The rule an allow
  // uses would be the permissive choice here: declining to match by name lets
  // a node the table places one region over run an app that named its own
  // region, so a ban would catch fewer nodes than the owner wrote. Taking both
  // keeps the self-report able only to STRENGTHEN a ban, never to grant
  // eligibility - the table remains the only thing that can say yes. A ban is
  // usually written for a reason the network cannot see, so the error worth
  // making is excluding a node that would have been fine.
  //
  // A deny the location itself catches rests on whatever placed the node; one
  // caught only by the self-reported name rests on the node's own report.
  const denied = geoCForbidden.map((locationNotAllowed) => locationNotAllowed.slice(3));
  if (denied.some((v) => v === myNodeLocationContinent || v === myNodeLocationContCountry || matchesTableRegionEntry(v))) {
    return fail(placedBy, GEO_REASON_FORBIDDEN);
  }
  if (denied.some(matchesSelfReportedRegionName)) {
    return fail(GeoSource.SELF, GEO_REASON_FORBIDDEN);
  }
  if (geoC.length) {
    const allowed = geoC.map((locationAllowed) => locationAllowed.slice(2));
    const nodeLocationOK = allowed.some((v) => v === myNodeLocationContinent || v === myNodeLocationContCountry
      || v === myNodeLocationContinentALL || v === myNodeLocationContCountryALL || v === myNodeLocationFullALL
      || matchesSelfReportedRegion(v) || matchesTableRegionEntry(v));
    if (!nodeLocationOK) {
      // Every allow entry missed. What the miss rests on is the weakest entry
      // that could still have admitted this node: a region pin in this node's
      // country that the table has a code for but no region for this node is
      // unproven, and one the vocabulary does not resolve was ruled out by the
      // self-reported name. Entries outside this node's country were ruled out
      // by its location.
      const regionPinsHere = allowed
        .map((v) => v.split('_'))
        .filter((parts) => parts.length >= 3 && parts[2] !== 'ALL' && inMyCountry(parts));
      if (regionPinsHere.some((parts) => entryRegionCode(parts) && !myTableRegion)) {
        return { verdict: GeoVerdict.UNKNOWN, source: null, reason: GEO_REASON_NOT_MATCHING };
      }
      if (regionPinsHere.some((parts) => !entryRegionCode(parts))) {
        return fail(GeoSource.SELF, GEO_REASON_NOT_MATCHING);
      }
      return fail(placedBy, GEO_REASON_NOT_MATCHING);
    }
  }

  return pass;
}

/**
 * Whether this node may take an app by its geolocation: inside it, or, for a
 * loose app (geolocationMode), anywhere its deny entries do not exclude - a loose
 * app may fill a gap outside its region. A deny is never relaxed.
 * @param {object} appSpecs App specifications, decrypted.
 * @returns {Promise<{verdict: string, source: (string|null), reason: (string|null), outside: boolean}>}
 *   `outside`: admitted only as a loose app outside its region
 */
async function geolocationAdmits(appSpecs) {
  const geo = await appGeolocationVerdict(appSpecs);
  if (geo.verdict === GeoVerdict.FAIL && geo.reason !== GEO_REASON_FORBIDDEN
    && geolocationMode.geolocationModeOf(appSpecs) === geolocationMode.GeolocationMode.LOOSE) {
    return {
      verdict: GeoVerdict.PASS, source: geo.source, reason: null, outside: true,
    };
  }
  return { ...geo, outside: false };
}

/**
 * To check app satisfaction of nodes restrictions for a node
 * @param {object} appSpecs App specifications.
 * @returns {boolean} True if all checks passed.
 */
async function checkAppNodesRequirements(appSpecs) {
  // Every version, not just v7. The spawner's filter was not the only place the v8
  // bypass lived: this gate skipped v8 entirely, so an app that reached an install by
  // any path other than selection was never checked against its own pin.
  if (appSpecs.version >= 7 && appSpecs.nodes && appSpecs.nodes.length) {
    // A failure narrows pin matching to addresses rather than refusing the install: a spec
    // naming this node by address needs no daemon, and nodePinning takes a missing outpoint
    // as "no collateral match" rather than "no match".
    const myCollateral = await generalService.obtainNodeCollateralInformation().catch((error) => {
      log.warn(`checkAppNodesRequirements - could not resolve node collateral, pins naming this node by collateral will not match: ${error.message}`);
      return null;
    });
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress();
    if (!localSocketAddr) {
      throw new Error('Unable to detect Flux IP address');
    }

    if (nodesNameThisNode(appSpecs.nodes, localSocketAddr, collateralOutpoint(myCollateral))) {
      return true;
    }
    throw new Error(`Application ${appSpecs.name} is not allowed to run on this node. Aborting.`);
  }

  return true;
}

/**
 * Get apps resource usage - placeholder for original appsResources function
 * @param {object} [options] Passed to resourceQueryService.appsResources.
 * @returns {Promise<object>} Resource usage information
 */
async function appsResources(options) {
  // Import locally to avoid circular dependency
  // eslint-disable-next-line global-require
  const resourceQueryService = require('../appQuery/resourceQueryService');
  return resourceQueryService.appsResources(options);
}

/**
 * Why this node cannot hold an app that asks for a data centre, or null when it
 * can or the published table cannot tell: the table classes the node as
 * residential. The one rule an update's requirements and the give-up pass both
 * read, so a node declines an update only where the give-up pass hands the app
 * back. A conflicting verdict, or none, is not a shortfall.
 * @param {object} appSpecs App specifications, decrypted.
 * @returns {Promise<string|null>}
 */
async function dataCenterShortfall(appSpecs) {
  if (appSpecs.version >= 8 && appSpecs.datacenter === true) {
    const network = await geolocationService.getNetworkClassification();
    if (network?.classification === networkClassifier.CLASSIFICATION.RESIDENTIAL) {
      return 'it requires a data center node and this node is residential';
    }
  }
  return null;
}

/**
 * Whether an app's `nodes` list names this node.
 */
const PinState = Object.freeze({
  // The specification names no nodes.
  UNPINNED: 'unpinned',
  NAMED: 'named',
  // Not named by the identifiers this node could read, and one of them could not be read.
  UNKNOWN: 'unknown',
  ELSEWHERE: 'elsewhere',
});

/**
 * Whether an app's `nodes` list names this node. An entry names a node by socket
 * address or by collateral outpoint, so a match stands on either identifier, and
 * "not named" needs both.
 * @param {object} appSpecs App specifications.
 * @returns {Promise<string>} A PinState.
 */
async function pinState(appSpecs) {
  const pinned = Array.isArray(appSpecs.nodes) ? appSpecs.nodes : [];
  if (!pinned.length) return PinState.UNPINNED;
  const collateral = await generalService.obtainNodeCollateralInformation().catch(() => null);
  const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress().catch(() => null);
  const outpoint = collateralOutpoint(collateral);
  if (nodesNameThisNode(pinned, localSocketAddr, outpoint)) return PinState.NAMED;
  return localSocketAddr && outpoint ? PinState.ELSEWHERE : PinState.UNKNOWN;
}

/**
 * Why this node is not the kind of node an app's specification asks for, or null
 * when it is or cannot tell: an enterprise app where the node does not run
 * ArcaneOS, a `nodes` list that names other nodes, a static IP where the node sees
 * it is behind NAT, or a data centre where the published table classes the node as
 * residential (dataCenterShortfall). An unknown or conflicting answer is not a
 * shortfall.
 * @param {object} appSpecs App specifications. An enterprise one is read without
 *   decrypting it where the node does not run ArcaneOS.
 * @returns {Promise<string|null>}
 */
async function nodeKindShortfall(appSpecs) {
  if (appSpecs.version >= 8 && appSpecs.enterprise && !process.env.FLUXOS_PATH) {
    return 'it is an enterprise app and this node does not run ArcaneOS';
  }
  if (await pinState(appSpecs) === PinState.ELSEWHERE) {
    return 'its specification names other nodes';
  }
  if (appSpecs.version >= 7 && appSpecs.staticip
    && geolocationService.getStaticIpState() === geolocationService.STATIC_IP_STATE.DYNAMIC) {
    return 'it requires a static IP address and this node is behind NAT';
  }
  return dataCenterShortfall(appSpecs);
}

/**
 * Why this node cannot hold an app's hardware, or null when it can.
 * Rejects when what the node has or holds cannot be read: an unread answer is
 * not a shortfall.
 *
 * The app is compared by its footprint, what it is counted at once admitted. An
 * installed app is never short of the disk it already holds: on a node over its
 * limit, only a specification that takes more is.
 * @param {object} appSpecs App specifications.
 * @param {object} [options]
 * @param {string} [options.replacing] Name of an installed app whose resources are not counted.
 * @param {boolean} [options.newInstall] The app is not installed here. Defaults to
 *   true when nothing is replaced. Only a new install is admitted against the swap
 *   pool's disk beyond what is paid, its own swap included: an update or redeploy refused here removes
 *   an app the node runs.
 * @returns {Promise<string|null>}
 */
async function hwShortfall(appSpecs, options = {}) {
  const newInstall = options.newInstall ?? !options.replacing;
  // appSpecs has hdd, cpu and ram assigned to correct tier
  const tier = await generalService.nodeTier();
  const needed = appFootprint(appSpecs, tier);
  const resourcesLocked = await appsResources({
    excludeApp: options.replacing,
    ...(newInstall && { arrivingComponents: needed.components }),
  });

  if (resourcesLocked.status !== 'success') {
    throw new Error('Unable to obtain locked system resources by Flux Apps. Aborting.');
  }

  const specs = await getNodeSpecs();
  const totalSpaceOnNode = specs.ssdStorage;
  if (totalSpaceOnNode === 0) {
    throw new Error('Unable to obtain the storage of this Flux Node from its benchmarks. Aborting.');
  }
  const useableSpaceOnNode = totalSpaceOnNode * 0.95 - config.lockedSystemResources.hdd - config.lockedSystemResources.extrahdd;
  const hddLockedByApps = resourcesLocked.data.appsHddLocked
    + (newInstall ? resourcesLocked.data.swapPoolHddHeld || 0 : 0);
  const availableSpaceForApps = useableSpaceOnNode - hddLockedByApps;
  if (needed.hdd > availableSpaceForApps && needed.hdd > (resourcesLocked.data.excludedHdd || 0)) {
    return 'Insufficient space on Flux Node to spawn an application';
  }

  const totalCpuOnNode = specs.cpuCores * 10;
  const useableCpuOnNode = totalCpuOnNode - config.lockedSystemResources.cpu;
  const cpuLockedByApps = resourcesLocked.data.appsCpusLocked * 10;
  const adjustedAppCpu = needed.cpu * 10;
  const availableCpuForApps = useableCpuOnNode - cpuLockedByApps;
  if (adjustedAppCpu > availableCpuForApps) {
    return 'Insufficient CPU power on Flux Node to spawn an application';
  }

  const totalRamOnNode = specs.ram;
  const useableRamOnNode = totalRamOnNode - config.lockedSystemResources.ram;
  const ramLockedByApps = resourcesLocked.data.appsRamLocked;
  const availableRamForApps = useableRamOnNode - ramLockedByApps;
  if (needed.ram > availableRamForApps) {
    return 'Insufficient RAM on Flux Node to spawn an application';
  }

  return null;
}

/**
 * To check app requirements of HW for a node
 * @param {object} appSpecs App specifications.
 * @param {object} [options]
 * @param {string} [options.replacing] Name of an installed app whose resources are not counted.
 * @param {boolean} [options.newInstall] As hwShortfall.
 * @returns {boolean} True if all checks passed.
 */
async function checkAppHWRequirements(appSpecs, options = {}) {
  const shortfall = await hwShortfall(appSpecs, options);
  if (shortfall) throw new Error(shortfall);
  return true;
}

/**
 * Checks the node has room for an app and reserves it for the operation holding
 * the app, as one step among admissions, so two apps cannot both be admitted into
 * room for one. The app's current row and reservation are left out of the check,
 * and an operation that already reserved this much is not checked again.
 * @param {object} appSpecs App specifications, decrypted.
 * @param {object} [options]
 * @param {boolean} [options.newInstall] The app is not installed here (hwShortfall).
 * @returns {Promise<void>} Rejects with the reason the app does not fit.
 */
function admitApp(appSpecs, { newInstall = false } = {}) {
  return admissionControl.admit(
    appSpecs.name,
    () => checkAppHWRequirements(appSpecs, { replacing: appSpecs.name, newInstall }),
    async () => appFootprint(appSpecs, await generalService.nodeTier()),
  );
}

/**
 * Reject apps that would leave <= 4 free vCores on the node once their CPU
 * reservation is added to everything currently locked. The headroom is needed
 * because FluxOS offers automatic CPU burst for enterprise apps, and burst
 * needs spare capacity to draw from.
 *
 * @param {object} appSpecs App specifications.
 * @returns {Promise<boolean>} True if enough burst headroom remains.
 * @throws if remaining free cores would be <= 4.
 */
async function checkAppCpuBurstHeadroom(appSpecs) {
  const tier = await generalService.nodeTier();
  const resourcesLocked = await appsResources();
  if (resourcesLocked.status !== 'success') {
    throw new Error('Unable to obtain locked system resources by Flux Apps. Aborting.');
  }
  const appHWrequirements = totalAppHWRequirements(appSpecs, tier);
  const specs = await getNodeSpecs();
  const systemReservedCores = config.lockedSystemResources.cpu / 10;
  const freeCoresAfterInstall = specs.cpuCores
    - systemReservedCores
    - resourcesLocked.data.appsCpusLocked
    - appHWrequirements.cpu;
  if (freeCoresAfterInstall <= 4) {
    throw new Error('Insufficient CPU burst headroom on Flux Node to spawn an application');
  }
  return true;
}

/**
 * To check app requirements to include HDD space, CPU power, RAM and GEO for a node
 * @param {object} appSpecs App specifications.
 * @returns {boolean} True if all checks passed.
 */
async function checkAppRequirements(appSpecs) {
  // appSpecs has hdd, cpu and ram assigned to correct tier
  await checkAppHWRequirements(appSpecs);
  // check geolocation
  checkAppStaticIpRequirements(appSpecs);
  checkAppDataCenterRequirements(appSpecs);
  await checkAppNodesRequirements(appSpecs);
  const geo = await geolocationAdmits(appSpecs);
  if (geo.verdict !== GeoVerdict.PASS) {
    throw new Error(geo.reason);
  }
  return true;
}

module.exports = {
  getNodeSpecs,
  setNodeSpecs,
  returnNodeSpecs,
  totalAppHWRequirements,
  appFootprint,
  hwShortfall,
  dataCenterShortfall,
  nodeKindShortfall,
  pinState,
  PinState,
  checkAppHWRequirements,
  admitApp,
  checkAppCpuBurstHeadroom,
  checkAppRequirements,
  nodeFullGeolocation,
  checkAppStaticIpRequirements,
  checkAppDataCenterRequirements,
  appGeolocationVerdict,
  geolocationAdmits,
  GeoVerdict,
  GeoSource,
  checkAppNodesRequirements,
  appsResources,
};
