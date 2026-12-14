const config = require('config');
const messageHelper = require('../messageHelper');
const daemonServiceUtils = require('./daemonServiceUtils');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');

let currentDaemonHeight = 0;
let currentDaemonHeader = config.daemon.initialHeaderFloor;
let lastSuccessfulRpcCall = null; // Track last successful getBlockchainInfo call
// Called with the daemon's height each time it is read.
const heightListeners = new Set();
// Called when the daemon answers a read after one it did not answer.
const recoveredListeners = new Set();
// The identity upgrade as fluxd last reported it: {activationHeight, active}, or
// null where fluxd reports none, as every fluxd before the identity release.
let identityUpgrade = null;
// The chain fluxd is on, as it last reported it (`chain_id`): 32 bytes, hex, in
// the byte order its identity signatures carry. Null where fluxd reports none.
let chainId = null;
const CHAIN_ID = /^[0-9a-f]{64}$/;

/**
 * Whether fluxd keeps the insight explorer's indexes. False only before fluxd
 * first reports them; from boot on (waitForFluxd), fluxd's latest answer.
 * @returns {boolean}
 */
function isInsightExplorer() {
  return daemonServiceUtils.insightIndexes() === true;
}

// == NON Daemon ==
/**
 * To check if daemon is synced.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
function isDaemonSynced(req, res) {
  const isSynced = {
    header: currentDaemonHeader,
    height: currentDaemonHeight,
    synced: false,
  };

  // Check if we have recent successful RPC communication (within 10 blocks = 300 seconds)
  const RPC_TIMEOUT_MS = 10 * 30 * 1000; // 10 blocks * 30 seconds per block
  const now = Date.now();

  if (lastSuccessfulRpcCall === null || (now - lastSuccessfulRpcCall) > RPC_TIMEOUT_MS) {
    // No recent successful RPC call - daemon is not responding
    isSynced.synced = false;
  } else if (currentDaemonHeight > currentDaemonHeader - 5) {
    // Recent RPC call AND height is close to header
    isSynced.synced = true;
  }

  const successResponse = messageHelper.createDataMessage(isSynced);
  return res ? res.json(successResponse) : successResponse;
}

/**
 * To show flux daemon blockchain sync status in logs.
 */
async function fluxDaemonBlockchainInfo() {
  try {
    const daemonBlockChainInfo = await daemonServiceUtils.executeCall('getBlockchainInfo', [], { useCache: false });
    if (daemonBlockChainInfo.status !== 'success') {
      log.error(daemonBlockChainInfo.data.message || daemonBlockChainInfo.data);
      return false;
    }
    currentDaemonHeight = daemonBlockChainInfo.data.blocks;
    // `features` holds every upgrade by name; `upgrades` holds one a branch id, and every
    // Flux upgrade shares one, so it names only the latest in force.
    const upgrade = daemonBlockChainInfo.data.features?.identity;
    identityUpgrade = Number.isSafeInteger(upgrade?.activationheight)
      ? { activationHeight: upgrade.activationheight, active: upgrade.status === 'active' }
      : null;
    chainId = CHAIN_ID.test(daemonBlockChainInfo.data.chain_id) ? daemonBlockChainInfo.data.chain_id : null;
    if (daemonBlockChainInfo.data.headers >= currentDaemonHeader) {
      currentDaemonHeader = daemonBlockChainInfo.data.headers;
    }
    lastSuccessfulRpcCall = Date.now();
    fluxEventBus.publish('daemon:polled', { height: currentDaemonHeight, headers: currentDaemonHeader });
    heightListeners.forEach((listener) => {
      Promise.resolve().then(() => listener(currentDaemonHeight)).catch((error) => log.error(error));
    });
    log.info(`Daemon Sync status: ${currentDaemonHeight}/${currentDaemonHeader}`);
    return true;
  } catch (error) {
    log.warn(error);
    return false;
  }
}

// Whether fluxd answered the last read of its height; null before the first.
let daemonReachable = null;

/**
 * Reads fluxd's height and headers, and tells the height listeners.
 * @returns {Promise<boolean>} Whether fluxd answered.
 */
async function readDaemonHeight() {
  const succeeded = await fluxDaemonBlockchainInfo();
  if (daemonReachable !== succeeded) {
    const recovered = daemonReachable === false;
    daemonReachable = succeeded;
    fluxEventBus.publish(succeeded ? 'daemon:recovered' : 'daemon:unreachable', {});
    if (recovered) {
      recoveredListeners.forEach((listener) => {
        Promise.resolve().then(() => listener()).catch((error) => log.error(error));
      });
    }
  }
  return succeeded;
}

// The read that comes when nothing asks for one sooner. Every read sets it again.
let nextHeightRead = null;
// The run of reads under way, and what has been asked for since its last one began.
let heightReads = null;
let heightReadAsked = null;

async function runHeightReads() {
  let nextReadMs;
  while (heightReadAsked) {
    const { announced } = heightReadAsked;
    heightReadAsked = null;
    // eslint-disable-next-line no-await-in-loop
    const succeeded = await readDaemonHeight();
    nextReadMs = announced && succeeded
      ? config.daemon.subscriptions.silenceThresholdMs
      : config.fluxapps.daemonInfoIntervalMs;
  }
  heightReads = null;
  nextHeightRead = setTimeout(refreshDaemonHeight, nextReadMs);
}

/**
 * Reads fluxd's height now, and again when nothing has asked for a read in a
 * while: silenceThresholdMs after a read that an announced block asked for, since
 * the next announcement is due well before it, and daemonInfoIntervalMs after any
 * other. fluxd announces nothing while it first syncs, and a fluxd without the
 * topic never does, so only a block that was announced is taken as a sign that
 * the next one will be.
 *
 * Reads do not overlap: one asked for during another runs once after it, however
 * many ask.
 * @param {{announced?: boolean}} [options] announced: fluxd announced a block.
 * @returns {Promise<void>} Resolves once the height has been read.
 */
function refreshDaemonHeight({ announced = false } = {}) {
  heightReadAsked = { announced: announced || heightReadAsked?.announced === true };
  if (!heightReads) {
    clearTimeout(nextHeightRead);
    heightReads = runHeightReads();
  }
  return heightReads;
}

/**
 * Starts reading fluxd's height, which goes on for the life of the process. A
 * further call is one more read: there is never a second timer.
 * @returns {Promise<void>} Resolves once the height has been read.
 */
function daemonBlockchainInfoService() {
  return refreshDaemonHeight();
}

/**
 * Calls `listener` with the daemon's height each time it is read.
 * @param {function(number): (void|Promise<void>)} listener
 * @returns {function(): void} Stops the calls.
 */
function onDaemonHeight(listener) {
  heightListeners.add(listener);
  return () => { heightListeners.delete(listener); };
}

/**
 * Calls `listener` when the daemon answers a read after one it did not answer.
 * @param {function(): (void|Promise<void>)} listener
 * @returns {function(): void} Stops the calls.
 */
function onDaemonRecovered(listener) {
  recoveredListeners.add(listener);
  return () => { recoveredListeners.delete(listener); };
}

/**
 * The identity upgrade as fluxd last reported it in getblockchaininfo's
 * `features`. A fluxd that reports it is of the identity release, and certifies
 * FluxOS's runtime key.
 * @returns {{activationHeight: number, active: boolean}|null} Null where fluxd
 *   reports no identity upgrade.
 */
function getIdentityUpgrade() {
  return identityUpgrade;
}

/**
 * The chain fluxd is on, as it last reported it in getblockchaininfo's
 * `chain_id`. Every identity signature fluxd makes names it, so a certificate is
 * checked against it (utils/runtimeCertificate).
 * @returns {string|null} 32 bytes, hex, in the byte order signed. Null where
 *   fluxd reports none.
 */
function getChainId() {
  return chainId;
}

function setCurrentDaemonHeight(newValue) {
  currentDaemonHeight = newValue;
}

function setCurrentDaemonHeader(newValue) {
  currentDaemonHeader = newValue;
}

function getCurrentDaemonHeight() {
  return currentDaemonHeight;
}

function getCurrentDaemonHeader() {
  return currentDaemonHeader;
}

function getLastSuccessfulRpcCall() {
  return lastSuccessfulRpcCall;
}

function setLastSuccessfulRpcCall(newValue) {
  lastSuccessfulRpcCall = newValue;
}

// A chain fact since the PON fork.
const BLOCK_MS = 30 * 1000;

/**
 * The chain's height now: while the daemon is synced to the chain's tip, the
 * height it last reported and a block for every BLOCK_MS since it reported it;
 * 0 - unknown - otherwise. The daemon is still taken as synced for a while after
 * its last answer, and the chain moves on meanwhile. A daemon behind the tip,
 * catching up or re-syncing, reports a height below the heights recorded while
 * it was synced, and would read every one of them as recent.
 * @returns {number}
 */
function chainHeight() {
  const { synced, height } = isDaemonSynced().data;
  if (!synced || !(height > 0)) return 0;
  return height + Math.max(0, Math.floor((Date.now() - lastSuccessfulRpcCall) / BLOCK_MS));
}

module.exports = {
  isInsightExplorer,
  // == NON Daemon ==
  isDaemonSynced,
  chainHeight,
  daemonBlockchainInfoService,
  onDaemonHeight,
  onDaemonRecovered,
  getIdentityUpgrade,
  getChainId,
  refreshDaemonHeight,

  // exports for testing purposes
  fluxDaemonBlockchainInfo,
  setCurrentDaemonHeight,
  setCurrentDaemonHeader,
  getCurrentDaemonHeight,
  getCurrentDaemonHeader,
  getLastSuccessfulRpcCall,
  setLastSuccessfulRpcCall,
};
