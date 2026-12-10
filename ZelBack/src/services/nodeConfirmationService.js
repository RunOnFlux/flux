const config = require('config');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const networkStateService = require('./networkStateService');
const { AsyncGate } = require('./utils/asyncGate');
const { peerManager } = require('./utils/FluxPeerManager');
const fluxEventBus = require('./utils/fluxEventBus');
const ownCollateral = require('./utils/ownCollateral');
const daemonNodeKey = require('./daemonService/daemonNodeKey');
const { socketAddressesMatch } = require('./utils/socketAddressUtils');
const log = require('../lib/log');

const DAEMON_STALE_MS = config.confirmation.daemonStaleMs;
const DAEMON_EXPIRED_MS = config.confirmation.daemonExpiredMs;

let daemonConfirmed = null;
// The address fluxd lists this node's collateral at while it confirms it.
let confirmedAt = null;
let daemonStale = false;
let messageCapable = false;
let started = false;
let lastSuccessfulPoll = null;
let capabilityCheck = Promise.resolve();

const confirmedGate = new AsyncGate();
const confirmationStatusGate = new AsyncGate();
const confirmationListeners = [];
const daemonStaleListeners = [];
const messageCapabilityListeners = [];
const expiredListeners = [];
const notConfirmedHereWaiters = [];

// The status getfluxnodestatus gives while fluxd loads its chain.
const LOADING_CHAIN = 'LOADING_CHAIN';
// The status getfluxnodestatus gives when this node's collateral is on none of
// fluxd's lists: the node is off the network until its operator starts it again.
const EXPIRED = 'expired';

let daemonStatus = null;

/**
 * Tells the confirmation listeners the node is confirmed or not.
 * @param {boolean} confirmed
 */
function announceConfirmation(confirmed) {
  fluxEventBus.publish('confirmation:changed', { confirmed });
  for (const cb of confirmationListeners) {
    try { cb(confirmed); } catch (e) { log.error(e); }
  }
}

function isConfirmed() {
  return daemonConfirmed;
}

function canSendMessages() {
  return messageCapable;
}

function isDaemonStale() {
  return daemonStale;
}

function waitForConfirmed() {
  return confirmedGate.wait();
}

function waitForConfirmationStatus() {
  return confirmationStatusGate.wait();
}

function onConfirmationChange(callback) {
  confirmationListeners.push(callback);
}

/**
 * Whether fluxd confirms this node's collateral at an address that is not this
 * node's own: the network lists it where this node is not, and it is heard nowhere
 * until a confirmation from this address moves the listing here.
 * @returns {boolean}
 */
function confirmedElsewhere() {
  const own = fluxNetworkHelper.getKnownLocalSocketAddress();
  return daemonConfirmed === true && own !== null && confirmedAt !== null && !socketAddressesMatch(confirmedAt, own);
}

/**
 * Resolves once fluxd does not confirm this node at its own address: it reports
 * the node not confirmed, or confirmed at another address. At once where it
 * already does not.
 * @returns {Promise<void>}
 */
function whenNotConfirmedHere() {
  if (daemonConfirmed === false || confirmedElsewhere()) return Promise.resolve();
  return new Promise((resolve) => { notConfirmedHereWaiters.push(resolve); });
}

function settleNotConfirmedHere() {
  if (daemonConfirmed !== false && !confirmedElsewhere()) return;
  notConfirmedHereWaiters.splice(0).forEach((resolve) => resolve());
}

function onDaemonStale(callback) {
  daemonStaleListeners.push(callback);
}

/**
 * Calls back each time fluxd starts reporting this node expired.
 * @param {Function} callback
 */
function onNodeExpired(callback) {
  expiredListeners.push(callback);
}

function onMessageCapabilityChange(callback) {
  messageCapabilityListeners.push(callback);
}

/**
 * Asks whether this node can be heard, when something that decides it may have
 * changed and the daemon holds it confirmed.
 * @returns {void}
 */
function recheckMessageCapability() {
  if (daemonConfirmed) checkMessageCapability().catch((error) => log.error(error));
}

/**
 * The node can no longer say what it is: asked again only while that can change
 * the answer, since the check itself reads the address.
 * @returns {void}
 */
function recheckWhileCapable() {
  if (messageCapable) recheckMessageCapability();
}

async function poll() {
  const prevDaemonConfirmed = daemonConfirmed;
  let rpcReachable = false;
  try {
    const response = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
    if (response.status === 'success') {
      rpcReachable = true;
      lastSuccessfulPoll = Date.now();
      daemonStale = false;
      // A fluxd still loading its chain names its collateral, not yet whether the
      // chain confirms the node: the confirmation stays as it was.
      if (response.data?.status !== LOADING_CHAIN) {
        daemonConfirmed = response.data?.status === 'CONFIRMED';
        confirmedAt = daemonConfirmed ? response.data?.ip || null : null;
      }
      const prevDaemonStatus = daemonStatus;
      daemonStatus = response.data?.status ?? null;
      if (daemonStatus === EXPIRED && prevDaemonStatus !== EXPIRED) {
        log.info('nodeConfirmationService - fluxd reports this node expired');
        for (const cb of expiredListeners) {
          try { cb(); } catch (e) { log.error(e); }
        }
      }
      ownCollateral.set(ownCollateral.fromStatus(response.data));
      daemonNodeKey.take(response.data);
    }
  } catch (error) {
    // RPC unreachable — keep previous daemonConfirmed value
  }

  // Future: use in-band NAK-based confirmation check instead of timeout.
  // See dev/in-band-confirmation-check.md
  if (!rpcReachable && lastSuccessfulPoll !== null) {
    const elapsed = Date.now() - lastSuccessfulPoll;

    // 125 min — remove apps, but messageCapable preserved (can still broadcast)
    if (elapsed > DAEMON_STALE_MS && !daemonStale) {
      daemonStale = true;
      log.warn(`nodeConfirmationService - Daemon unreachable for ${Math.round(elapsed / 60000)} minutes, stale`);
      for (const cb of daemonStaleListeners) {
        try { cb(); } catch (e) { log.error(e); }
      }
    }

    // 320 min — definitively expired on-chain, set daemonConfirmed false
    if (elapsed > DAEMON_EXPIRED_MS && daemonConfirmed) {
      daemonConfirmed = false;
      confirmedGate.close();
      log.warn('nodeConfirmationService - Daemon unreachable for full expiration window, confirmation lost');
      announceConfirmation(false);
    }
  }

  if (rpcReachable) {
    if (daemonConfirmed) {
      confirmedGate.open();
    } else {
      confirmedGate.close();
    }
    if (prevDaemonConfirmed !== daemonConfirmed) {
      const direction = daemonConfirmed ? 'gained' : 'lost';
      log.info(`nodeConfirmationService - Confirmation ${direction}`);
      announceConfirmation(daemonConfirmed);
    }
  }

  settleNotConfirmedHere();

  if (!daemonConfirmed) {
    // eslint-disable-next-line no-use-before-define
    setMessageCapable(false, 'not confirmed by daemon');
    return;
  }

  if (prevDaemonConfirmed !== daemonConfirmed) await checkMessageCapability();
}

/**
 * Whether this node can be heard: it is listed at the address it reports, under
 * its key, it holds the peers its messages travel by (the peer threshold), and
 * no move of its own is under way. Asked when any of those changes, and told to
 * the capability listeners when the answer does. One check runs at a time, so two
 * started together cannot both report the same change.
 * @returns {Promise<void>}
 */
function checkMessageCapability() {
  capabilityCheck = capabilityCheck.then(readMessageCapability, readMessageCapability);
  return capabilityCheck;
}

async function readMessageCapability() {
  let newMessageCapable = false;
  try {
    // Read at each check: the node key the chain records for a node changes when
    // its owner binds or renews its keys, and the list then shows the new one.
    const read = await fluxNetworkHelper.getFluxNodePublicKey();
    const ourPubkey = read && typeof read === 'string' ? read : null;

    // ASKED FRESH, NOT OF THE CACHE. This is the only reader here that establishes
    // whether this node can still be heard: it can when the network lists it at its
    // own address. An address the node cannot produce now is what makes it stop
    // claiming it can broadcast: neither fluxd's decided address nor one in
    // FluxBench's benchmark results. A value served from memory answers the
    // address and not the question.
    const localSocketAddr = await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
    if (localSocketAddr && ourPubkey && peerManager.isAboveThreshold() && !fluxNetworkHelper.ownMoveUnderway()) {
      const node = await networkStateService.getFluxnodeBySocketAddress(localSocketAddr);
      if (node && node.pubkey === ourPubkey) {
        newMessageCapable = true;
      }
    }
  } catch (error) {
    log.warn(`nodeConfirmationService - Message capability check failed: ${error.message}`);
  }

  setMessageCapable(newMessageCapable, `confirmed=${daemonConfirmed}`);
}

/**
 * Sets whether this node can be heard, and tells the capability listeners and the
 * bus when that changes.
 * @param {boolean} capable
 * @param {string} reason Logged.
 * @returns {void}
 */
function setMessageCapable(capable, reason) {
  if (messageCapable === capable) return;
  messageCapable = capable;
  log.info(`nodeConfirmationService - Message capability ${capable ? 'gained' : 'lost'} (${reason})`);
  fluxEventBus.publish('messageCapability:changed', { capable });
  for (const cb of messageCapabilityListeners) {
    try { cb(capable); } catch (e) { log.error(e); }
  }
}

/**
 * The node has an address, or a new one: whether it can be heard, and whether
 * fluxd confirms it here, are asked again.
 * @returns {void}
 */
function ownAddressLearned() {
  recheckMessageCapability();
  settleNotConfirmedHere();
}

function scheduleNext() {
  setTimeout(async () => {
    await poll();
    scheduleNext();
  }, config.confirmation.pollIntervalMs);
}

async function start() {
  if (started) return;
  started = true;
  fluxNetworkHelper.onLocalSocketAddressKnown(ownAddressLearned);
  fluxNetworkHelper.onLocalSocketAddressChange(ownAddressLearned);
  fluxNetworkHelper.onLocalSocketAddressUnresolved(recheckWhileCapable);
  fluxNetworkHelper.onOwnMoveUnderwayChange(recheckMessageCapability);
  networkStateService.onUpdated(recheckMessageCapability);
  peerManager.on('peerThresholdReached', recheckMessageCapability);
  peerManager.on('peersBelowThreshold', recheckMessageCapability);
  ownCollateral.onChange(recheckMessageCapability);
  daemonNodeKey.onChange(recheckMessageCapability);
  await poll();
  confirmationStatusGate.open();
  scheduleNext();
  log.info(`nodeConfirmationService - Started (confirmed=${daemonConfirmed}, messageCapable=${messageCapable})`);
}

module.exports = {
  isConfirmed,
  isDaemonStale,
  canSendMessages,
  waitForConfirmed,
  waitForConfirmationStatus,
  onConfirmationChange,
  whenNotConfirmedHere,
  onDaemonStale,
  onNodeExpired,
  onMessageCapabilityChange,
  start,
};
