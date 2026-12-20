const config = require('config');
const daemonServiceFluxnodeRpcs = require('./daemonService/daemonServiceFluxnodeRpcs');
const fluxNetworkHelper = require('./fluxNetworkHelper');
const networkStateService = require('./networkStateService');
const { AsyncGate } = require('./utils/asyncGate');
const { socketAddressesMatch } = require('./utils/socketAddressUtils');
const { peerManager } = require('./utils/FluxPeerManager');
const ownCollateral = require('./utils/ownCollateral');
const daemonNodeKey = require('./daemonService/daemonNodeKey');
const daemonServiceMiscRpcs = require('./daemonService/daemonServiceMiscRpcs');
const { BLOCK_MS, CONFIRMATION_EXPIRY_BLOCKS, SLOW_BLOCKS_MARGIN } = require('./utils/chainFacts');
const fluxEventBus = require('./utils/fluxEventBus');
const log = require('../lib/log');

const DAEMON_STALE_MS = config.confirmation.daemonStaleMs;

let daemonConfirmed = null;
let started = false;
let lastSuccessfulPoll = null;
// When the network expires this node at the latest, as fluxd last confirmed it; null while
// fluxd does not confirm it. Past it, a fluxd that has stopped answering ends the
// confirmation, so the confirmation ends whether fluxd comes back or not.
let expiresAt = null;
// The block that last confirmed the node, as of the moment set from the chain's height;
// null when the moment was not set from it.
let expiryConfirmedAt = null;
let capabilityCheck = Promise.resolve();

// fluxd confirms this node: unknown until fluxd first gives a status other than
// LOADING_CHAIN.
const confirmed = new AsyncGate('confirmed', { unknown: true });
// fluxd has said whether it confirms this node.
const confirmationKnown = new AsyncGate('confirmationKnown');
// The chain lists this node at the address it holds. Only there can it hold peers:
// a peer refuses a node listed elsewhere until it has heard the node's move.
// Unknown while `confirmed` is.
const listedHere = new AsyncGate('listedHere', { below: [confirmed], unknown: true });
// Where fluxd last said the chain lists this node.
let listedAt = null;
// The node can be heard: listed at the address it reports, under its key, holding
// the peers its messages travel by, and no move of its own under way.
const heard = new AsyncGate('heard');
// fluxd has answered within DAEMON_STALE_MS of its last answer.
const daemonAnswering = new AsyncGate('daemonAnswering', { open: true });
const expiredListeners = [];

// The status getfluxnodestatus gives while fluxd loads its chain.
const LOADING_CHAIN = 'LOADING_CHAIN';
// The status getfluxnodestatus gives when this node's collateral is on none of
// fluxd's lists: the node is off the network until its operator starts it again.
const EXPIRED = 'expired';

let daemonStatus = null;

function isConfirmed() {
  return daemonConfirmed;
}

function canSendMessages() {
  return heard.ready;
}

function isDaemonStale() {
  return !daemonAnswering.ready;
}

function waitForConfirmed() {
  return confirmed.wait();
}

function waitForConfirmationStatus() {
  return confirmationKnown.wait();
}

/**
 * Resolves once fluxd's status says the chain does not list this node at the
 * address it holds, fluxd confirming it nowhere included. fluxd unanswered or
 * loading its chain says nothing either way.
 * @returns {Promise<void>}
 */
async function whenNotListedHere() {
  await fluxNetworkHelper.waitForLocalSocketAddress();
  // eslint-disable-next-line no-use-before-define
  readListedHere();
  await listedHere.waitClosed();
}

/**
 * Calls back each time fluxd starts reporting this node expired.
 * @param {Function} callback
 * @returns {function(): void} Stops the calls.
 */
function onNodeExpired(callback) {
  expiredListeners.push(callback);
  return () => {
    const at = expiredListeners.indexOf(callback);
    if (at !== -1) expiredListeners.splice(at, 1);
  };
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
  if (heard.ready) recheckMessageCapability();
}

/**
 * Sets when the network expires this node at the latest, from fluxd's status: none for a
 * node fluxd does not confirm. A confirmation lasts CONFIRMATION_EXPIRY_BLOCKS past the
 * block that last confirmed the node, timed from the chain's height while fluxd is synced,
 * and stands while fluxd reports that same confirmation. Otherwise the network holds the
 * confirmation fluxd reports no longer than that span past the answer, the only bound
 * while the chain's height is unknown.
 * @param {object} status getfluxnodestatus's data.
 * @returns {void}
 */
function readExpiry(status) {
  if (status?.status !== 'CONFIRMED') {
    if (status?.status !== LOADING_CHAIN) {
      expiresAt = null;
      expiryConfirmedAt = null;
    }
    return;
  }
  const lastConfirmed = Number(status.last_confirmed_height);
  const height = daemonServiceMiscRpcs.chainHeight();
  if (lastConfirmed > 0 && height) {
    expiresAt = Date.now() + (lastConfirmed + CONFIRMATION_EXPIRY_BLOCKS + SLOW_BLOCKS_MARGIN - height) * BLOCK_MS;
    expiryConfirmedAt = lastConfirmed;
  } else if (expiryConfirmedAt === null || lastConfirmed !== expiryConfirmedAt) {
    expiresAt = Date.now() + (CONFIRMATION_EXPIRY_BLOCKS + SLOW_BLOCKS_MARGIN) * BLOCK_MS;
    expiryConfirmedAt = null;
  }
}

async function poll() {
  const prevDaemonConfirmed = daemonConfirmed;
  let rpcReachable = false;
  try {
    const response = await daemonServiceFluxnodeRpcs.getFluxNodeStatus();
    if (response.status === 'success') {
      rpcReachable = true;
      lastSuccessfulPoll = Date.now();
      daemonAnswering.open('fluxd answered');
      // A fluxd still loading its chain names its collateral, not yet whether the
      // chain confirms or has expired the node: all stay as they were.
      if (response.data?.status !== LOADING_CHAIN) {
        daemonConfirmed = response.data?.status === 'CONFIRMED';
        listedAt = response.data?.ip ?? null;
        const prevDaemonStatus = daemonStatus;
        daemonStatus = response.data?.status ?? null;
        if (daemonStatus === EXPIRED && prevDaemonStatus !== EXPIRED) {
          log.info('nodeConfirmationService - fluxd reports this node expired');
          for (const cb of expiredListeners) {
            try { cb(); } catch (e) { log.error(e); }
          }
        }
      }
      ownCollateral.set(ownCollateral.fromStatus(response.data));
      daemonNodeKey.take(response.data);
      // eslint-disable-next-line no-use-before-define
      readExpiry(response.data);
    }
  } catch (error) {
    // RPC unreachable — keep previous daemonConfirmed value
  }
  fluxEventBus.count('confirmation:polled', 'status', rpcReachable ? (daemonStatus ?? 'none') : 'unanswered');

  // Future: use in-band NAK-based confirmation check instead of timeout.
  // See dev/in-band-confirmation-check.md
  if (!rpcReachable && lastSuccessfulPoll !== null) {
    const elapsed = Date.now() - lastSuccessfulPoll;

    // 125 min — remove apps; `heard` stands (it can still broadcast)
    if (elapsed > DAEMON_STALE_MS && daemonAnswering.ready) {
      log.warn(`nodeConfirmationService - Daemon unreachable for ${Math.round(elapsed / 60000)} minutes, stale`);
      daemonAnswering.close(`fluxd unanswered for ${Math.round(elapsed / 60000)} minutes`);
    }

    // Past the moment the network expires the node, a question fluxd leaves unanswered
    // ends the confirmation it last gave.
    if (expiresAt !== null && Date.now() >= expiresAt && daemonConfirmed) {
      daemonConfirmed = false;
      log.warn('nodeConfirmationService - fluxd unanswered past this node\'s confirmation expiry, confirmation lost');
      confirmed.close('fluxd unanswered past the node\'s confirmation expiry');
      confirmationKnown.open('fluxd unanswered past the node\'s confirmation expiry');
    }
  }

  if (rpcReachable && daemonConfirmed !== null) {
    if (prevDaemonConfirmed !== daemonConfirmed) log.info(`nodeConfirmationService - Confirmation ${daemonConfirmed ? 'gained' : 'lost'}`);
    if (daemonConfirmed) confirmed.open('fluxd confirms the node');
    else confirmed.close(`fluxd reports ${daemonStatus ?? 'no status'}`);
    confirmationKnown.open(`fluxd reports ${daemonStatus ?? 'no status'}`);
    // eslint-disable-next-line no-use-before-define
    readListedHere();
  }

  if (!daemonConfirmed) {
    // eslint-disable-next-line no-use-before-define
    setMessageCapable(false, 'not confirmed by daemon');
    return;
  }

  if (prevDaemonConfirmed !== daemonConfirmed) await checkMessageCapability();
}

/**
 * Whether this node can be heard: it is listed at the address it reports, under
 * its key, it holds the network its messages travel by (peerManager.network), and
 * no move of its own is under way. Asked when any of those changes; the answer
 * opens or closes `heard`. One check runs at a time, so two started together
 * cannot both report the same change.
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
    if (localSocketAddr && ourPubkey && peerManager.network.ready && !fluxNetworkHelper.ownMoveUnderway()) {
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
 * Opens or closes `listedHere`: whether the chain lists this node at the address
 * it holds, as fluxd last said.
 * @returns {void}
 */
function readListedHere() {
  if (!confirmed.known) return;
  const held = fluxNetworkHelper.getKnownLocalSocketAddress();
  if (daemonConfirmed && listedAt && held && socketAddressesMatch(listedAt, held)) listedHere.open(`listed at ${held}`);
  else listedHere.close(`listed at ${listedAt ?? 'no address'}, holds ${held ?? 'no address'}`);
}

/**
 * Opens or closes `heard`.
 * @param {boolean} capable
 * @param {string} reason
 * @returns {void}
 */
function setMessageCapable(capable, reason) {
  if (heard.ready === capable) return;
  log.info(`nodeConfirmationService - Message capability ${capable ? 'gained' : 'lost'} (${reason})`);
  if (capable) heard.open(reason);
  else heard.close(reason);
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
  fluxNetworkHelper.address.onChange((known) => (known ? recheckMessageCapability() : recheckWhileCapable()));
  fluxNetworkHelper.onLocalSocketAddressChange(() => {
    recheckMessageCapability();
    readListedHere();
  });
  fluxNetworkHelper.addressSettled.onChange(recheckMessageCapability);
  networkStateService.onUpdated(recheckMessageCapability);
  peerManager.network.onChange(recheckMessageCapability);
  ownCollateral.onChange(recheckMessageCapability);
  daemonNodeKey.onChange(recheckMessageCapability);
  await poll();
  scheduleNext();
  log.info(`nodeConfirmationService - Started (confirmed=${daemonConfirmed}, messageCapable=${heard.ready})`);
}

module.exports = {
  isConfirmed,
  isDaemonStale,
  canSendMessages,
  waitForConfirmed,
  waitForConfirmationStatus,
  whenNotListedHere,
  onNodeExpired,
  confirmed,
  confirmationKnown,
  listedHere,
  heard,
  daemonAnswering,
  start,
};
