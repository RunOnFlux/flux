const fs = require('fs').promises;
const config = require('config');
const log = require('../../lib/log');
const { PeerRequests } = require('../utils/peerRequests');
const dbHelper = require('../dbHelper');
const appHashSyncService = require('./appHashSyncService');
const peerNotification = require('./peerNotification');
const tempMessageHold = require('./tempMessageHold');
const registryManager = require('../appDatabase/registryManager');
const heldAppMessages = require('./heldAppMessages');
const globalState = require('../utils/globalState');
const peerCodec = require('../utils/peerCodec');
const { appSyncEvents, EVENTS } = require('../utils/appSyncEvents');
const fluxEventBus = require('../utils/fluxEventBus');
const { nodeSigner } = require('../utils/nodeSigner');
const fluxCommunicationUtils = require('../fluxCommunicationUtils');
const {
  LOG_STREAMS, SPAWNER_STREAMS, STREAMS, listenMinutes,
} = require('../utils/syncStreams');

const startupCollection = config.database.local.collections.nodeStartupTracker;

const STATES = Object.freeze({
  INITIALIZING: 'INITIALIZING',
  SYNCING: 'SYNCING',
  READY: 'READY',
  DEGRADED: 'DEGRADED',
  RESYNCING: 'RESYNCING',
});

const MIN_SYNC_COMPLETIONS = config.fluxapps.appSyncMinCompletions ?? 3;
const SYNC_TIMEOUT_MS = config.fluxapps.syncTimeoutMs ?? 120000;
const HASH_SYNC_MAX_RETRIES = config.fluxapps.hashSyncMaxRetries ?? 3;
const HASH_SYNC_RETRY_MS = config.fluxapps.hashSyncRetryMs ?? 300000;
// A chain fact, not a policy: blocks are 30 seconds since the PON fork
// (config.fluxapps.daemonPONFork), so two a minute. Not a knob - a node that
// disagrees with the chain about this converts appSyncListenMinutes into the
// wrong number of blocks and waits the wrong length of time in silence.
const BLOCKS_PER_MINUTE = 2;
// THE TWO WAYS A PEER CAN BE QUIET, and they mean different things.
//
// A slot must be able to fail and its replacement still finish inside the
// budget, so with S as a healthy peer's completion time - about a minute on
// our fleet - both of these have to satisfy `deadline + S <= SYNC_TIMEOUT_MS`.
// At 120s that leaves 50s and 30s of slack respectively.
//
// FIRST_RESPONSE is "never spoke". The only work between our send and the
// peer's first batch is a signature check, one indexed query and serialising
// 2000 documents, so a tenth of the budget is about an order of magnitude more
// than it needs - and a peer that has sent NOTHING is unambiguous, because a
// peer with nothing to report still sends an empty final batch.
//
// STALL is "spoke, then stopped", which needs more room because a peer may
// legitimately be working between batches. A quarter caps what a stalled peer
// can spend. In production it also lands inside the transport's own liveness
// window (wsPingIntervalMs * wsMaxMissedPongs = 45s), so the sync replaces a
// stalled peer before the socket layer has decided it is dead.
const FIRST_RESPONSE_MS = Math.max(1, Math.floor(SYNC_TIMEOUT_MS / 12));
const STALL_MS = Math.max(1, Math.floor(SYNC_TIMEOUT_MS / 4));

// How each stream is asked for: the request's wire type, its encoder, its name in the
// log, and the capability a peer advertises when it serves the stream (none: every
// peer that syncs app state serves it).
const STREAM_REQUESTS = Object.freeze({
  apptemp: { type: peerCodec.MSG_TYPE.REQUEST_TEMP_MESSAGES, encode: peerCodec.encodeRequestTempMessages, label: 'temp messages' },
  apprunning: { type: peerCodec.MSG_TYPE.REQUEST_APP_RUNNING, encode: peerCodec.encodeRequestAppRunning, label: 'apprunning' },
  appinstalling: { type: peerCodec.MSG_TYPE.REQUEST_APP_INSTALLING, encode: peerCodec.encodeRequestAppInstalling, label: 'appinstalling' },
  apperrors: { type: peerCodec.MSG_TYPE.REQUEST_APP_INSTALLING_ERRORS, encode: peerCodec.encodeRequestAppInstallingErrors, label: 'apperrors' },
  sessionrevocations: {
    type: peerCodec.MSG_TYPE.REQUEST_SESSION_REVOCATIONS,
    encode: peerCodec.encodeRequestSessionRevocations,
    label: 'session revocations',
    capability: 'sessionRevocationsSync',
  },
  appinstructions: {
    type: peerCodec.MSG_TYPE.REQUEST_APP_INSTRUCTIONS,
    encode: peerCodec.encodeRequestAppInstructions,
    label: 'app instructions',
    capability: 'appInstructionsSync',
  },
});

/**
 * Each asked peer's requests for the streams it is asked for, signed. In version 1 a
 * stream's request is the same for every peer. In version 2 each is signed for the peer
 * it goes to, by the collateral the list shows at its address, and a peer the list shows
 * nothing at is left out.
 * @param {object} signer From nodeSigner.
 * @param {Array<{peer: {key: string}, streams: string[]}>} asks
 * @param {number} requestTs
 * @returns {Promise<Map<string, object>|null>} Each peer's requests by stream, by peer
 *   key; null when a signature failed.
 */
async function signedSyncRequests(signer, asks, requestTs) {
  const frames = new Map();
  if (signer.version === 2) {
    for (const { peer, streams } of asks) {
      // eslint-disable-next-line no-await-in-loop
      const to = await fluxCommunicationUtils.collateralAt(peer.key);
      if (!to) {
        log.info(`AppSyncOrchestrator - ${peer.key} is not listed: no sync request is signed for it`);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const signatures = await Promise.all(streams.map((stream) => signer.sign(
        peerCodec.buildSyncSignatureMessageV2(STREAM_REQUESTS[stream].type, 0, requestTs, signer.from, to),
      )));
      if (signatures.some((signature) => !signature)) return null;
      const sender = { from: signer.from, to, cert: signer.cert };
      frames.set(peer.key, Object.fromEntries(streams.map((stream, i) => [
        stream, peerCodec.encodeSignedSyncRequestV2(STREAM_REQUESTS[stream].type, 0, requestTs, sender, signatures[i]),
      ])));
    }
    return frames;
  }
  const streams = [...new Set(asks.flatMap((ask) => ask.streams))];
  const signatures = await Promise.all(streams.map((stream) => signer.sign(peerCodec.buildSyncSignatureMessage(STREAM_REQUESTS[stream].type, 0, requestTs))));
  if (signatures.some((signature) => !signature)) return null;
  const same = Object.fromEntries(streams.map((stream, i) => [stream, STREAM_REQUESTS[stream].encode(0, requestTs, signer.pubKey, signatures[i])]));
  asks.forEach(({ peer }) => frames.set(peer.key, same));
  return frames;
}

/**
 * Whether a peer serves a stream.
 * @param {{remoteCapabilities?: Set<string>}} peer
 * @param {string} stream
 * @returns {boolean}
 */
function servesStream(peer, stream) {
  const { capability } = STREAM_REQUESTS[stream];
  return !capability || Boolean(peer.remoteCapabilities?.has(capability));
}

/**
 * A fresh sync of every stream: for each, the peers that have delivered it, the
 * requests outstanding for it and how each ended, and whether enough peers have
 * delivered it.
 *
 * One place, because it is built at construction and again whenever a sync
 * starts over, and a stream present in one copy and not the other is a
 * requirement that quietly stops being checked.
 * @returns {{[stream: string]: {answered: Set<string>, requests: PeerRequests, synced: boolean}}}
 */
function freshStreams() {
  return Object.fromEntries(STREAMS.map((stream) => [stream, {
    answered: new Set(),
    requests: new PeerRequests(),
    synced: false,
  }]));
}

// The orchestrator started and not yet stopped, read by the test-state snapshot.
let running = null;

class AppSyncOrchestrator {
  #state = STATES.INITIALIZING;
  #blockEmitter = null;
  #getEligibleSyncPeers = null;
  #onPeerEvent = null;
  #offPeerEvent = null;
  #waitForNetworkState = null;
  #networkReady = false;
  /**
   * Whether the peer set is up RIGHT NOW, mirroring FluxPeerManager's latch.
   *
   * A level, not a one-way latch, because the block fallback is gated on it: a
   * latch that never falls cannot say a peer set was lost, and that it was lost
   * is the whole point of the gate.
   *
   * It tracks the HYSTERETIC pair, because that is the pair the two events it
   * rides on are emitted from: up at appSyncPeerThreshold (12), down at
   * appSyncDegradedThreshold (4). Not a raw count - a node oscillating between
   * 5 and 11 peers is the case the hysteresis exists to absorb, and a gate
   * that reset on any dip below 12 would never let such a node finish.
   */
  #peersReady = false;
  /**
   * Whether the readiness budget is standing still for want of peers.
   *
   * Carried so the condition can be announced on its edges rather than on every
   * block. The two peer events each log their own crossing, but a node that has
   * never reached the threshold fires neither and simply never accrues - the
   * one road to READY quietly shut, with nothing anywhere saying so.
   * @type {boolean}
   */
  #budgetStalled = false;
  #explorerSynced = false;
  #hashSyncComplete = false;
  /**
   * The initial hash sync failed every attempt it gets. Block-driven hash
   * retries run once the initial sync has completed or given up.
   * @type {boolean}
   */
  #hashSyncGaveUp = false;
  #dbRebuilt = false;
  #blocksSinceSyncStarted = 0;
  #blockReceivedHandler = null;
  #peerThresholdHandler = null;
  #peersBelowHandler = null;
  #stopLocalDatabaseWatch = null;

  #stopDroppedWatch = null;
  #peerConnectedHandler = null;
  #peerDisconnectedHandler = null;
  #ephemeralSyncHandler = null;
  #ephemeralRefusedHandler = null;
  #ephemeralUnverifiedHandler = null;

  #ephemeralWriteFailedHandler = null;
  #ephemeralProgressHandler = null;
  #ephemeralBusyHandler = null;

  #hashCheckRequestedHandler = null;

  // An operator's check of every missing app message, waiting for the node.
  #hashCheckRequested = false;
  #broadcastStarted = null;
  #started = false;
  #syncInProgress = false;
  /**
   * Each stream's sync (freshStreams). A stream is synced once
   * MIN_SYNC_COMPLETIONS separate peers have delivered it: WHICH peers, not how
   * many answers, since three answers from one peer are one peer's view.
   *
   * A stream's requests are ONE record per peer: the deadline hangs off it, the
   * stream's pool counts it, the candidate filter reads it, and the response
   * path asks it whether an arriving answer is still wanted. A record stands
   * after it ends - a peer that has answered or declined a stream is not asked
   * for it again - until the round that opened it discards it. A peer that
   * declined one stream is still a candidate for the others.
   */
  #streams = freshStreams();
  // Streams whose completion is paused at the authority checkpoint, so later
  // answers do not pause a second completion of the same stream behind it.
  #completionHeld = new Set();
  // apptemp heard for its lifetime is complete once what was held is checked.
  #timerHoldChecked = false;
  // Peers whose chunks this node is working through, so no clock runs against them.
  #workingOn = new Set();
  #syncTimeout = null;
  /**
   * Whether this node has spent its state-sync budget.
   *
   * The budget bounds THE attempt, not one round inside an open-ended series of
   * them: when it runs out the attempt is over, listening is what carries each
   * stream still short to completion, and nothing is asked for those until the
   * sync genuinely starts again - which is a drop below the peer threshold and
   * a recovery, or a restart. A log stream (LOG_STREAMS), which listening cannot
   * complete, goes on being asked of each peer that joins. Without it "how long before this node gives up"
   * has no answer, because a peer joining an hour later would open another one.
   */
  #syncBudgetSpent = false;
  #reconciling = false;
  #reconcileAgain = false;
  #hashSyncAttempts = 0;
  #hashSyncRetryTimer = null;
  #lastBlockHeight = 0;
  #fluxVersion = null;

  // Whether this version's once-per-upgrade hash retry reset has run, or was
  // already recorded as run. The version marker is written only once it has.
  #upgradeResetDone = false;
  #heartbeatInterval = null;
  #bootContext = null;
  #canSendMessages = false;
  #isAboveThreshold = () => false;

  constructor(options = {}) {
    this.#blockEmitter = options.blockEmitter;
    this.#getEligibleSyncPeers = options.getEligibleSyncPeers;
    this.#onPeerEvent = options.onPeerEvent;
    this.#offPeerEvent = options.offPeerEvent;
    this.#isAboveThreshold = options.isAboveThreshold ?? (() => false);
    this.#waitForNetworkState = options.networkStateReady ?? null;
    this.#fluxVersion = options.fluxVersion ?? null;
  }

  get state() {
    return this.#state;
  }

  /**
   * Where this node's state-sync attempt stands. While it is `open` the node
   * asks peers that connect for each stream not yet synced; `complete` (every
   * stream synced) and `budgetSpent` ask nobody until the attempt starts again.
   * @returns {'open'|'complete'|'budgetSpent'}
   */
  syncAttempt() {
    if (this.#allStreamsSynced()) return 'complete';
    if (this.#syncBudgetSpent) return 'budgetSpent';
    return 'open';
  }

  /**
   * Blocks this node has heard with its peer set up since its sync started: the
   * count each stream's listening time is measured against.
   * @returns {number}
   */
  heardBlocks() {
    return this.#blocksSinceSyncStarted;
  }

  #setState(newState) {
    const prevState = this.#state;
    if (prevState === newState) return;
    this.#state = newState;
    globalState.appSyncState = newState;
    fluxEventBus.publish('orchestrator:stateChanged', { from: prevState, to: newState });
    if (prevState === STATES.READY && newState !== STATES.READY) {
      appSyncEvents.emit(EVENTS.READINESS_LOST);
    }
    if (newState === STATES.READY && prevState !== STATES.READY) {
      appSyncEvents.emit(EVENTS.SPAWNER_READY);
    }
  }

  async start(bootContext) {
    if (this.#started) return;
    this.#started = true;
    running = this;
    log.info(`AppSyncOrchestrator - Starting in state ${this.#state}`);

    this.#bootContext = bootContext;
    this.#startHeartbeat();

    // count comes from the edge, which carries the size that crossed it. The level read
    // below has no count to report - and asking for one would be a dependency taken on for
    // a log line - so it says which of the two paths got here instead.
    this.#peerThresholdHandler = (count) => {
      log.info(`AppSyncOrchestrator - Peer threshold reached (${count === undefined ? 'already above it at start' : `${count} peers`})`);
      this.#peersReady = true;
      this.#holdLogBeforeItStarts(null);
      this.#tryStartSync();
    };
    this.#peersBelowHandler = (count) => {
      log.info(`AppSyncOrchestrator - Peers below threshold (${count} peers)`);
      this.#peersReady = false;
      this.#onPeersDegraded();
    };
    this.#stopLocalDatabaseWatch?.();
    this.#stopLocalDatabaseWatch = globalState.localDatabase.onChange((answering) => {
      if (answering) this.#onLocalDatabaseBack();
    });
    this.#stopDroppedWatch?.();
    this.#stopDroppedWatch = heldAppMessages.onDropped((why) => this.#onAppMessagesDropped(why));
    // Every join, because a peer arriving while the pool is short is what can
    // fill it. `peerThresholdReached` is a latched edge that fires once, so it
    // says nothing about a pool that has since lost a member; without this the
    // only remaining road is listening, 125 minutes of SYNCING with the spawner
    // paused.
    //
    // Note it announces a change rather than deciding anything: the threshold
    // crossing emits both events from the same call, so this and the handler
    // above run in the same tick, and it is the reconciler that makes that
    // safe rather than either of them knowing about the other.
    this.#peerConnectedHandler = () => this.#reconcile();
    this.#onPeerEvent('peerThresholdReached', this.#peerThresholdHandler);
    this.#onPeerEvent('peersBelowThreshold', this.#peersBelowHandler);
    this.#onPeerEvent('peerConnected', this.#peerConnectedHandler);
    this.#peerDisconnectedHandler = (peerKey, connectionId) => this.#onPeerDisconnected(peerKey, connectionId);
    this.#onPeerEvent('peerDisconnected', this.#peerDisconnectedHandler);

    // peerThresholdReached is edge-triggered and latched in FluxPeerManager:
    // if peers connected fast enough that the threshold was crossed BEFORE the
    // subscriptions above (e.g. inbound reconnects racing a restart), the edge
    // has already fired and never re-fires, which would leave #peersReady
    // false and stall ephemeral state sync until the block timer. Read the
    // level after subscribing to the edge.
    if (this.#isAboveThreshold() && !this.#peersReady) {
      this.#peerThresholdHandler();
    }

    this.#ephemeralSyncHandler = (stream, peerKey) => this.#onEphemeralSyncComplete(stream, peerKey);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_COMPLETE, this.#ephemeralSyncHandler);

    this.#ephemeralRefusedHandler = (stream, peerKey) => this.#onEphemeralSyncRefused(stream, peerKey);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_REFUSED, this.#ephemeralRefusedHandler);

    // A frame this node cannot verify cannot be attributed to a stream, so every
    // stream the peer was answering ends.
    this.#ephemeralUnverifiedHandler = (peerKey) => this.#endFailedRequest(peerKey, STREAMS, 'unverified', 'sent a response this node could not verify', 'ephemeralSync:peerUnverified');
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_UNVERIFIED, this.#ephemeralUnverifiedHandler);

    this.#ephemeralWriteFailedHandler = (stream, peerKey) => this.#endFailedRequest(peerKey, [stream], 'writeFailed', 'sent a response this node could not record', 'ephemeralSync:peerWriteFailed');
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, this.#ephemeralWriteFailedHandler);

    this.#ephemeralProgressHandler = (peerKey) => this.#onEphemeralSyncProgress(peerKey);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_PROGRESS, this.#ephemeralProgressHandler);

    this.#ephemeralBusyHandler = (peerKey) => this.#onEphemeralSyncBusy(peerKey);
    appSyncEvents.on(EVENTS.EPHEMERAL_SYNC_BUSY, this.#ephemeralBusyHandler);


    this.#hashCheckRequestedHandler = () => {
      this.#hashCheckRequested = true;
      this.#runRequestedHashCheck();
    };
    appSyncEvents.on(EVENTS.HASH_CHECK_REQUESTED, this.#hashCheckRequestedHandler);

    this.#blockReceivedHandler = (blockHeight) => {
      this.#onBlocksProcessed(blockHeight);
    };
    this.#blockEmitter.on('blocksProcessed', this.#blockReceivedHandler);

    fluxEventBus.publish('orchestrator:started', { state: this.#state, bootContext });

    if (this.#waitForNetworkState) {
      await this.#waitForNetworkState();
      this.#networkReady = true;
      log.info('AppSyncOrchestrator - Network state ready');
    } else {
      this.#networkReady = true;
    }
    // Before any block arrives, because a node that listens 0 minutes to a stream
    // is complete for it from the moment it starts and a peer may ask it first.
    this.#publishStreamCompleteness();

    // #peersReady may already be true here (live edge during the network-state
    // wait, or the latched-level check above), so always attempt the start.
    this.#tryStartSync();
  }

  #tryStartSync() {
    if (!this.#networkReady || !this.#peersReady) return;
    this.#onPeersReady();
  }

  /**
   * Record that one peer delivered one stream.
   * @param {string} stream utils/syncStreams name
   * @param {string} peerKey ip:port of the peer that answered.
   * @returns {void}
   */
  #onEphemeralSyncComplete(stream, peerKey) {
    const sync = this.#streams[stream];
    if (sync === undefined || sync.synced) return;
    // An answer nobody can attribute cannot be counted. A completion whose peer
    // is missing means the response path stopped saying who it came from - a
    // fault to report, not to absorb.
    if (!peerKey) {
      log.error(`AppSyncOrchestrator - ${stream} sync complete with no peer, not counted`);
      return;
    }
    // A message admitted while the request was open can finish after it ended:
    // timed out, or ended for an answer that could not be verified or recorded.
    if (!sync.requests.isOpen(peerKey)) {
      log.info(`AppSyncOrchestrator - ${stream} sync complete from ${peerKey} after its request ended, not counted`);
      return;
    }
    sync.answered.add(peerKey);
    // The record stands as answered: a peer that has given its whole view of
    // this stream has nothing left to add to it and is not asked for it again.
    sync.requests.settle(peerKey, 'answered');
    log.info(`AppSyncOrchestrator - ${stream} sync complete from ${peerKey} (${sync.answered.size}/${MIN_SYNC_COMPLETIONS} peers)`);
    fluxEventBus.publish('ephemeralSync:peerComplete', {
      syncType: stream,
      peer: peerKey,
      completions: sync.answered.size,
      required: MIN_SYNC_COMPLETIONS,
    });
    if (this.#completionHeld.has(stream) || sync.answered.size < MIN_SYNC_COMPLETIONS) return;
    this.#completeStreamOnceChecked(stream);
  }

  #allStreamsSynced() {
    return STREAMS.every((stream) => this.#streams[stream].synced);
  }

  // Every stream has the answers it needs, whether or not this node has finished checking
  // them, or is not asked for yet: a stream waiting on this node's own work is not
  // waiting on a peer.
  #allStreamsAnswered() {
    return STREAMS.every((stream) => this.#streams[stream].synced
      || this.#streams[stream].answered.size >= MIN_SYNC_COMPLETIONS
      || !this.#mayAsk(stream));
  }

  // The budget bounds waiting on peers, so it stops once no stream is waiting on one.
  #stopBudgetOnceAnswered() {
    if (!this.#syncTimeout || !this.#allStreamsAnswered()) return;
    clearTimeout(this.#syncTimeout);
    this.#syncTimeout = null;
  }

  /**
   * Complete a stream once everything it brought has been checked.
   *
   * What is left after the answers are in is this node's own work: pending
   * registrations held for the registry are checked before apptemp counts.
   *
   * Released into a reset or a stop, it completes nothing: the answers it was
   * holding belong to an attempt that has ended.
   * @param {string} stream
   * @returns {Promise<void>}
   */
  async #completeStreamOnceChecked(stream) {
    const attempt = this.#streams[stream];
    this.#completionHeld.add(stream);
    this.#stopBudgetOnceAnswered();
    if (stream === 'apptemp') await tempMessageHold.drained();
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.APPSYNC_BEFORE_AUTHORITATIVE);
    this.#completionHeld.delete(stream);
    const current = this.#streams[stream];
    if (!this.#started || current.synced) return;
    if (current === attempt) {
      this.#completeStream(stream);
    } else if (current.answered.size >= MIN_SYNC_COMPLETIONS) {
      this.#completeStreamOnceChecked(stream);
    }
  }

  #completeStream(stream) {
    const sync = this.#streams[stream];
    sync.synced = true;
    this.#publishStreamCompleteness();
    const outstanding = sync.requests.settleAll('timedOut');
    if (outstanding) {
      log.info(`AppSyncOrchestrator - ${outstanding} ${stream} ${outstanding === 1 ? 'request was' : 'requests were'} still outstanding when the stream completed`);
    }
    log.info(`AppSyncOrchestrator - ${stream} sync complete`);
    fluxEventBus.publish('ephemeralSync:streamComplete', { syncType: stream, completions: sync.answered.size });
    if (this.#allStreamsSynced()) {
      log.info('AppSyncOrchestrator - All state syncs complete');
      fluxEventBus.publish('ephemeralSync:allComplete', this.#completionCounts());
    }
    this.#checkReadiness();
    this.#reconcile();
  }

  /**
   * How many peers have delivered each stream, for a log line or an event.
   * @returns {{[stream: string]: number}}
   */
  #completionCounts() {
    return Object.fromEntries(STREAMS.map((stream) => [stream, this.#streams[stream].answered.size]));
  }

  /**
   * How many requests are open for each stream, for an event.
   * @returns {{[stream: string]: number}}
   */
  #openCounts() {
    return Object.fromEntries(STREAMS.map((stream) => [stream, this.#streams[stream].requests.openCount()]));
  }

  /**
   * Start waiting on a peer for one stream, with a deadline for it saying anything at all.
   * @param {string} stream
   * @param {{key: string, connectionId?: number}} peer
   * @returns {void}
   */
  #openRequest(stream, peer) {
    this.#streams[stream].requests.open(peer.key, {
      channel: peer.connectionId ?? null,
      timeoutMs: FIRST_RESPONSE_MS,
      onTimeout: (peerKey) => this.#onRequestDeadline(stream, peerKey, 'said nothing'),
    });
  }

  /**
   * End every request still outstanding, because the round they belong to has.
   *
   * Closing them is what stops their answers being accepted, so the response
   * gate and the deadlines read one fact and cannot disagree about whether a
   * peer is still being waited on. A peer that was mid-answer when the budget
   * ran out is recorded as having run out of time, which is what happened.
   * @param {string} why For the log.
   * @returns {number} how many were still outstanding.
   */
  #closeRound(why) {
    const outstanding = STREAMS.reduce((sum, stream) => sum + this.#streams[stream].requests.settleAll('timedOut'), 0);
    if (outstanding) {
      log.info(`AppSyncOrchestrator - ${outstanding} state-sync ${outstanding === 1 ? 'request was' : 'requests were'} still outstanding when ${why}`);
    }
    return outstanding;
  }

  /**
   * #closeRound, sparing the requests finishing work already received.
   * @param {string} why For the log.
   * @returns {void}
   */
  #closeUnfinishedRound(why) {
    let outstanding = 0;
    STREAMS.forEach((stream) => {
      const { requests } = this.#streams[stream];
      requests.keys().forEach((peerKey) => {
        if (!requests.isFinishingWork(peerKey) && requests.settle(peerKey, 'timedOut')) outstanding += 1;
      });
    });
    if (outstanding) {
      log.info(`AppSyncOrchestrator - ${outstanding} state-sync ${outstanding === 1 ? 'request was' : 'requests were'} still outstanding when ${why}`);
    }
  }

  /**
   * Anything arriving from a peer proves it is working, so the clock on every
   * stream it is answering restarts.
   *
   * The first arrival moves it off the short "never spoke" deadline and onto
   * the longer stall one, because a peer part-way through a large answer is
   * doing exactly what was asked and may legitimately pause between batches.
   * @param {string} peerKey ip:port
   * @returns {void}
   */
  #onEphemeralSyncProgress(peerKey) {
    this.#workingOn.delete(peerKey);
    STREAMS.forEach((stream) => {
      const { requests } = this.#streams[stream];
      if (requests.isFinishingWork(peerKey)) {
        requests.settle(peerKey, 'timedOut');
        return;
      }
      requests.note(peerKey, {
        timeoutMs: STALL_MS,
        onTimeout: (key) => this.#onRequestDeadline(stream, key, 'stopped mid-answer'),
      });
    });
  }

  /**
   * This node is working through what a peer sent, so the peer is not being waited on.
   * @param {string} peerKey ip:port
   * @returns {void}
   */
  #onEphemeralSyncBusy(peerKey) {
    this.#workingOn.add(peerKey);
    STREAMS.forEach((stream) => this.#streams[stream].requests.note(peerKey));
  }

  /**
   * A peer that is still connected and is not delivering a stream.
   *
   * A closed socket ends its requests the moment it closes, a refusal ends one
   * on the answer, and the round ending ends every one of them. So reaching
   * here means the peer is still there and has nothing to show for the time.
   * @param {string} stream
   * @param {string} peerKey ip:port
   * @param {string} why What the peer did, for the log.
   * @returns {void}
   */
  #onRequestDeadline(stream, peerKey, why) {
    const sync = this.#streams[stream];
    if (!sync.requests.settle(peerKey, 'timedOut')) return;
    if (sync.synced) return;
    log.warn(`AppSyncOrchestrator - ${peerKey} ${why} on ${stream} within its deadline, asking another peer`);
    fluxEventBus.publish('ephemeralSync:peerTimedOut', { peer: peerKey, syncType: stream, reason: why });
    this.#reconcile();
  }

  /**
   * A peer whose connection ended can never answer, so its request for every stream ends too.
   *
   * A peer gets ONE attempt per stream per sync. Its connection dying is its
   * answer to this attempt, so each record closes rather than being discarded,
   * and stands: a peer that dials back in is one already tried. Told about the
   * CONNECTION, so an announcement about a connection a request was not
   * written into says nothing about it.
   * @param {string} peerKey ip:port
   * @param {number|null} connectionId The connection that ended.
   * @returns {void}
   */
  #onPeerDisconnected(peerKey, connectionId) {
    const ended = STREAMS.filter((stream) => this.#streams[stream].requests
      .settle(peerKey, 'disconnected', { channel: connectionId ?? null }));
    if (!ended.length || this.#allStreamsSynced()) return;
    log.info(`AppSyncOrchestrator - ${peerKey} went away with a sync outstanding (${ended.join(', ')}), asking another peer`);
    fluxEventBus.publish('ephemeralSync:peerDisconnected', { peer: peerKey, connectionId: connectionId ?? null, syncTypes: ended });
    this.#reconcile();
  }

  /**
   * Whether a sync response arriving on this connection is still wanted.
   *
   * The request record answers it, so the gate that admits a response and the
   * deadline that gives up on one read the same fact. Asked with the socket
   * because a reconnected peer is a different connection: the request went into
   * the old one, and nothing on the new one answers it.
   * @param {{key: string, connectionId?: number}} peerSocket
   * @param {string} [stream] The stream the response carries; any stream when absent.
   * @returns {boolean}
   */
  isSyncResponseWanted(peerSocket, stream) {
    if (!peerSocket) return false;
    const match = { channel: peerSocket.connectionId ?? null };
    if (stream !== undefined) return Boolean(this.#streams[stream]?.requests.isOpen(peerSocket.key, match));
    return STREAMS.some((name) => this.#streams[name].requests.isOpen(peerSocket.key, match));
  }

  /**
   * Whether a sync frame arriving now is taken: some stream's request to this
   * peer is open and not only finishing work already received, so no peer holds
   * an attempt open past its budget.
   * @param {{key: string, connectionId?: number}} peerSocket
   * @returns {boolean}
   */
  isSyncArrivalWanted(peerSocket) {
    if (!peerSocket) return false;
    const match = { channel: peerSocket.connectionId ?? null };
    return STREAMS.some((stream) => {
      const { requests } = this.#streams[stream];
      return requests.isOpen(peerSocket.key, match) && !requests.isFinishingWork(peerSocket.key);
    });
  }

  /**
   * A peer declined a stream, which is not a completion.
   *
   * That stream's request ends as declined, so the peer is not asked for it
   * again and the stream's pool shows a deficit the next pass fills from
   * another peer. Its other streams are untouched.
   * @param {string} stream
   * @param {string} peerKey ip:port of the peer that declined.
   * @returns {void}
   */
  #onEphemeralSyncRefused(stream, peerKey) {
    const sync = this.#streams[stream];
    if (sync === undefined || sync.synced) return;
    if (!peerKey) {
      log.error(`AppSyncOrchestrator - ${stream} sync declined with no peer, cannot replace it`);
      return;
    }
    if (sync.requests.settle(peerKey, 'declined')) {
      log.info(`AppSyncOrchestrator - ${peerKey} declined the ${stream} sync, asking another peer`);
    }
    // Unconditional, because the deficit decides: a refusal from a peer this
    // node never asked leaves the pool whole, and a whole pool asks nobody.
    this.#reconcile();
  }

  /**
   * End a peer's request whose answer cannot be taken, and ask another peer.
   *
   * Ended here rather than on a deadline: an answer with a hole in it cannot be
   * counted whatever else arrives, and waiting the peer out would spend one of very
   * few slots on it. The record stands, so the peer is not asked again on this
   * connection.
   * @param {string} peerKey
   * @param {string[]} streams The streams whose answers cannot be taken.
   * @param {string} outcome What the request is settled as.
   * @param {string} why For the log.
   * @param {string} busEvent Published when this ended a request.
   */
  #endFailedRequest(peerKey, streams, outcome, why, busEvent) {
    if (this.#allStreamsSynced()) return;
    if (!peerKey) {
      log.error(`AppSyncOrchestrator - A sync response named no peer (${outcome}), cannot replace it`);
      return;
    }
    const ended = streams.filter((stream) => this.#streams[stream]?.requests.settle(peerKey, outcome));
    if (ended.length) {
      log.warn(`AppSyncOrchestrator - ${peerKey} ${why} (${ended.join(', ')}), asking another peer`);
      fluxEventBus.publish(busEvent, { peer: peerKey, syncTypes: ended });
    }
    this.#reconcile();
  }

  async #onPeersReady() {
    if (this.#state === STATES.DEGRADED) {
      this.#setState(STATES.RESYNCING);
      log.info('AppSyncOrchestrator - Peers recovered, resyncing');
    }

    this.#startAppRunningBroadcast();
    this.#reconcile();

    if (this.#state === STATES.RESYNCING) {
      if (this.#syncInProgress) return;
      await this.#runHashSync();
      this.#checkReadiness();
    }
  }

  /**
   * How many more peers have to be asked for each stream not yet synced.
   *
   * A stream is synced once MIN_SYNC_COMPLETIONS peers have delivered it, so
   * that many of its requests are outstanding at once - no more, which is what
   * stops a boot becoming a second round for every peer that arrives, and no
   * fewer, which is what left one waiting on a peer that was never going to
   * reply.
   * @returns {{[stream: string]: number}} only the streams still short
   */
  #syncDeficits() {
    const deficits = {};
    STREAMS.forEach((stream) => {
      const sync = this.#streams[stream];
      if (sync.synced || !this.#mayAsk(stream)) return;
      const short = MIN_SYNC_COMPLETIONS - sync.answered.size - sync.requests.openCount();
      if (short > 0) deficits[stream] = short;
    });
    return deficits;
  }

  /**
   * Whether this node may ask its peers for a stream yet.
   *
   * An app instruction is verified against the app as this node's registry holds it,
   * and a delegate's against the session revocations, so the instructions are asked
   * for once the registry is rebuilt and the revocations are synced; until then an
   * answer would be refused for want of them.
   * @param {string} stream
   * @returns {boolean}
   */
  #mayAsk(stream) {
    if (stream !== 'appinstructions') return true;
    return this.#dbRebuilt && this.#streams.sessionrevocations.synced;
  }

  /**
   * Bring each stream's pool of outstanding sync requests back to what it should be.
   *
   * The only reader-and-writer of the request tables. Everything that changes
   * what a pool ought to look like - the peer threshold, a peer joining or
   * leaving, a refusal, a deadline - says so by calling this, and none of them
   * decides anything itself. That is the difference between a level and a
   * poke: a trigger that decided would have to know what the others had just
   * done.
   *
   * A call arriving while a pass is running marks the tables dirty and returns,
   * and the pass runs again to pick up whatever changed. Serialising them is
   * what holds the pool cap: a pass counts the deficits, then fetches a signing
   * key before it can reserve anything, so a second one admitted in that window
   * would count the same deficits and fill them a second time. It also means a
   * burst of joins fetches the key once.
   *
   * The re-run is not a formality. What lands during a pass is a peer leaving
   * or a deadline firing, both of which close a request and widen a deficit the
   * pass already counted - so the shortfall it left behind is asked for
   * immediately rather than waiting on the next unrelated event.
   *
   * It terminates: the only thing a pass can do to dirty the tables itself is
   * lose a peer while writing to them, and that peer is then not a candidate, so
   * the loop is bounded by the number of candidates.
   * @returns {Promise<void>}
   */
  async #reconcile() {
    if (this.#reconciling) {
      this.#reconcileAgain = true;
      return;
    }
    this.#reconciling = true;
    try {
      do {
        this.#reconcileAgain = false;
        // eslint-disable-next-line no-await-in-loop
        await this.#reconcilePass();
      } while (this.#reconcileAgain);
    } catch (error) {
      // NOBODY IS HOLDING THIS PROMISE. Every trigger calls and returns, and one
      // of them is a timer, so a throw here is a rejection with no owner, which
      // node raises to the process handler in apiServer and answers by exiting.
      // A failed pass leaves the pools short exactly as the passes that give up
      // and return do, and the next trigger asks again.
      log.error(`AppSyncOrchestrator - Reconcile pass failed: ${error.message}`);
    } finally {
      this.#reconciling = false;
    }
  }

  async #reconcilePass() {
    if (this.#allStreamsSynced()) return;
    // IS THE PEER SET UP. Before the threshold is first crossed there is nobody
    // worth asking; once the count has fallen below the degraded level this node
    // has judged its own gossip unreliable, and a survey gathered from what it
    // has left is not one to complete a sync on. #peersReady falls on that edge
    // before the state does, so DEGRADED needs no check of its own here.
    //
    // Recovery needs nothing here: crossing the threshold again raises the
    // level and moves the state to RESYNCING before #onPeersReady reconciles.
    if (!this.#networkReady || !this.#peersReady) return;

    // Counted once, before the key fetch, and they can only be too LOW by the
    // time that returns: nothing opens a request but this pass, and the guard
    // means no other pass is running. Anything that CLOSES one in the meantime
    // marks the tables dirty on its way past, so the re-run asks for whatever
    // this pass left behind.
    // Once the budget is spent, listening carries every other stream to completion;
    // a log stream has no listening to fall back on, so it goes on being asked of
    // each peer that joins.
    const deficits = this.#syncDeficits();
    if (this.#syncBudgetSpent) {
      Object.keys(deficits).filter((stream) => !LOG_STREAMS.includes(stream)).forEach((stream) => { delete deficits[stream]; });
    }
    if (!Object.keys(deficits).length) return;

    let signer;
    try {
      signer = await nodeSigner();
      if (!signer) throw new Error('this node cannot sign as itself');
    } catch (error) {
      log.error(`AppSyncOrchestrator - Failed to sign sync requests: ${error.message}`);
      return;
    }

    // Each peer is asked for the short streams it has no record in. A record in
    // a stream means the peer has had its turn at that stream in this attempt,
    // whether it answered, declined, ran out of time or dropped; it is only
    // dropped when the whole attempt restarts.
    const asks = [];
    for (const peer of this.#getEligibleSyncPeers()) {
      if (!Object.values(deficits).some((short) => short > 0)) break;
      const streams = Object.keys(deficits)
        .filter((stream) => deficits[stream] > 0 && !this.#streams[stream].requests.has(peer.key) && servesStream(peer, stream));
      if (streams.length) {
        streams.forEach((stream) => { deficits[stream] -= 1; });
        asks.push({ peer, streams });
      }
    }

    if (!asks.length) {
      const still = Object.entries(deficits).map(([stream, short]) => `${stream}=${short}`).join(' ');
      log.info(`AppSyncOrchestrator - No peer left to ask, state-sync answers still needed: ${still}`);
      return;
    }

    const requestTs = Date.now();

    // Every signature is in hand before the first record opens. Signing can
    // still fail once the key is known - it answers null rather than throwing -
    // and a record opened ahead of one is a peer marked asked with a deadline
    // armed and nothing sent.
    const frames = await signedSyncRequests(signer, asks, requestTs);
    if (!frames) {
      log.error('AppSyncOrchestrator - Failed to sign sync requests: this node could not sign as itself');
      return;
    }
    const sent = asks.filter(({ peer }) => frames.has(peer.key));
    if (!sent.length) {
      log.info('AppSyncOrchestrator - No peer left to ask is listed, so none can be asked in version 2');
      return;
    }

    for (const { peer, streams } of sent) streams.forEach((stream) => this.#openRequest(stream, peer));

    for (const stream of STREAMS.filter((name) => sent.some(({ streams }) => streams.includes(name)))) {
      const peers = sent.filter(({ streams }) => streams.includes(stream)).map(({ peer }) => peer);
      this.#sendRequests(peers, STREAM_REQUESTS[stream].label, (peer) => frames.get(peer.key)[stream]);
    }
    // OUTSTANDING IS EACH STREAM'S POOL CAP ITSELF, and it is published because
    // nothing outside can work it out: two rounds opened in one pass are two
    // events, and a decline is answered here without reaching the event stream.
    fluxEventBus.publish('ephemeralSync:requested', {
      peerCount: sent.length,
      peers: sent.map(({ peer }) => peer.key),
      streams: Object.fromEntries(sent.map(({ peer, streams }) => [peer.key, streams])),
      outstanding: this.#openCounts(),
    });

    if (!this.#syncTimeout && !this.#syncBudgetSpent) {
      const budget = setTimeout(async () => {
        await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.APPSYNC_BEFORE_BUDGET_SPENT);
        // Held at the checkpoint, the attempt may have been reset and a new one
        // opened; this budget then belongs to neither.
        if (this.#syncTimeout !== budget) return;
        this.#syncTimeout = null;
        if (this.#allStreamsAnswered()) return;
        this.#workingOn.forEach((peerKey) => STREAMS.forEach((stream) => this.#streams[stream].requests.finishWork(peerKey)));
        this.#closeUnfinishedRound('the budget ran out');
        this.#syncBudgetSpent = true;
        STREAMS.forEach((stream) => this.#streams[stream].requests.discardAllButFinishing());
        const counts = this.#completionCounts();
        const answered = Object.entries(counts).map(([stream, count]) => `${stream}=${count}`).join(' ');
        log.warn(`AppSyncOrchestrator - Sync timeout, peers answered: ${answered}`);
        fluxEventBus.publish('ephemeralSync:budgetSpent', { answered: counts });
      }, SYNC_TIMEOUT_MS);
      this.#syncTimeout = budget;
    }
  }

  #sendRequests(peers, label, frameFor) {
    const peerKeys = peers.map((p) => p.key).join(', ');
    log.info(`AppSyncOrchestrator - Requesting ${label} sync from ${peers.length} peers: ${peerKeys}`);
    for (const peer of peers) {
      try {
        peer.send(frameFor(peer));
      } catch (error) {
        log.error(`AppSyncOrchestrator - Failed to request ${label} from ${peer.key}: ${error.message}`);
      }
    }
  }

  #onPeersDegraded() {
    this.#appDatabaseStale('Degraded, pausing spawner');
  }

  /**
   * App messages the local database did not write were dropped (heldAppMessages): the app
   * database has lost them, and is synced again, at once while the database answers and
   * otherwise once it does.
   * @param {string} why
   * @returns {void}
   */
  #onAppMessagesDropped(why) {
    this.#appDatabaseStale(`App messages dropped unwritten (${why}); synced again`, { resyncing: true });
    if (globalState.localDatabase.ready) this.#onLocalDatabaseBack();
  }

  /**
   * The local database answers again: the sync starts over, from peers or the
   * block fallback.
   * @returns {void}
   */
  #onLocalDatabaseBack() {
    if (this.#state === STATES.DEGRADED) this.#tryStartSync();
  }

  /**
   * The app database is no longer current: the sync starts over.
   * @param {string} why Logged.
   * @param {{resyncing?: boolean}} [options] `resyncing`: a resync under way starts
   *   over too.
   * @returns {void}
   */
  #appDatabaseStale(why, { resyncing = false } = {}) {
    // ZEROED, and before the state check, because this is not a state
    // transition - it is the counter losing its meaning. #blocksSinceSyncStarted
    // is a claim about time spent in a position to hear announcements, and the
    // peer set has just gone, or the local database stopped storing what peers
    // sent, so credit earned before the gap does not add to credit earned after it. The state check below only admits READY and
    // SYNCING; a node in RESYNCING that loses its peers again changes no state
    // at all and has exactly the same false credit to lose.
    //
    // It also stops the node answering peers' requests for any stream until it
    // has earned that again, and that is a correction rather than a price. What
    // listening buys is the claim that every sender of a stream's messages has
    // had time to reach THIS NODE; a node below appSyncDegradedThreshold (4
    // peers) was not hearing them, so answering anyway served a view it no longer
    // had. Everything else this method does already takes that view - it drops
    // #hashSyncComplete, #dbRebuilt, globalState.appDatabase.ready and every
    // stream's sync.
    this.#blocksSinceSyncStarted = 0;
    if (this.#state === STATES.READY || this.#state === STATES.SYNCING || (resyncing && this.#state === STATES.RESYNCING)) {
      this.#setState(STATES.DEGRADED);
      this.#hashSyncComplete = false;
      this.#dbRebuilt = false;
      globalState.appDatabaseSynced.close('not synced');
      this.#resetSyncState();
      log.warn(`AppSyncOrchestrator - ${why}`);
    }
    this.#publishStreamCompleteness();
  }

  #resetSyncState() {
    // Everything asked in the round that is ending is forgotten outright, not
    // set aside: the sync starts over, so a peer already tried is a peer to
    // try again rather than one to skip.
    STREAMS.forEach((stream) => this.#streams[stream].requests.discardAll());
    this.#workingOn.clear();
    this.#timerHoldChecked = false;
    this.#syncBudgetSpent = false;
    this.#streams = freshStreams();
    this.#publishStreamCompleteness();
    this.#hashSyncAttempts = 0;
    this.#hashSyncGaveUp = false;
    if (this.#syncTimeout) {
      clearTimeout(this.#syncTimeout);
      this.#syncTimeout = null;
    }
    if (this.#hashSyncRetryTimer) {
      clearTimeout(this.#hashSyncRetryTimer);
      this.#hashSyncRetryTimer = null;
    }
  }

  #onBlocksProcessed(blockHeight) {
    const count = this.#lastBlockHeight > 0 ? blockHeight - this.#lastBlockHeight : 1;
    this.#lastBlockHeight = blockHeight;
    if (!this.#explorerSynced) {
      this.#explorerSynced = true;
      log.info(`AppSyncOrchestrator - Explorer synced at block ${blockHeight}`);
      if (this.#state === STATES.INITIALIZING) {
        this.#setState(STATES.SYNCING);
        this.#runInitialSync();
      }
    }
    if (this.#state === STATES.SYNCING || this.#state === STATES.READY || this.#state === STATES.RESYNCING) {
      // ONLY WHILE THERE ARE PEERS. The fallback is a bound on a sync attempt
      // that is not finishing; it was also, silently, a bound on having nobody
      // to attempt with, and those are not the same thing. A node that asked
      // and got no answer has waited; a node that asked nobody has not.
      //
      // This is the whole of the invariant: every gate #checkReadiness waives
      // is waived by this counter, so a counter that cannot advance without
      // peers is a node that cannot reach READY without them. There is no
      // separate peer condition for a later change to forget.
      if (this.#peersReady) {
        this.#blocksSinceSyncStarted += count;
        if (this.#budgetStalled) {
          this.#budgetStalled = false;
          log.info('AppSyncOrchestrator - Peer threshold met, the readiness budget is advancing again');
        }
      } else if (!this.#budgetStalled) {
        // SAID ON THE EDGE, in both directions. A node below the threshold
        // cannot reach READY at all, and for a node that has never been above it
        // that is the only symptom there is: no peer event has fired, so the
        // only other account of it is a budget that does not move. Repeating it
        // every block would report a condition that has not changed.
        this.#budgetStalled = true;
        log.warn('AppSyncOrchestrator - Readiness budget not advancing: the peer set is below appSyncPeerThreshold, so this node cannot reach READY');
      }
      this.#holdLogBeforeItStarts(blockHeight);
      this.#publishStreamCompleteness();
      this.#checkReadiness();
      this.#checkHashRetry(blockHeight);
    }
    this.#runRequestedHashCheck();
  }

  /**
   * Runs the check an operator asked for, once no hash sync or registry build holds
   * the node; a request made while one runs waits for a later block.
   * @returns {Promise<void>}
   */
  async #runRequestedHashCheck() {
    if (!this.#hashCheckRequested || this.#syncInProgress) return;
    this.#hashCheckRequested = false;
    this.#syncInProgress = true;
    try {
      await appHashSyncService.syncMissingHashes({ force: true, currentHeight: this.#lastBlockHeight });
    } catch (error) {
      log.error(`AppSyncOrchestrator - Requested hash check failed: ${error.message}`);
    } finally {
      this.#syncInProgress = false;
    }
  }

  /**
   * Looks for the app messages that are due at a block. A block that comes while a search
   * runs starts none; what it left due is found by the next.
   * @param {number} blockHeight
   * @returns {Promise<void>}
   */
  async #checkHashRetry(blockHeight) {
    if (!this.#hashSyncComplete && !this.#hashSyncGaveUp) return;
    if (!this.#canSendMessages) return;
    if (this.#syncInProgress) return;

    try {
      if (!this.#upgradeResetDone) {
        await this.#checkVersionUpgrade();
        await this.#writeVersionMarker();
      }
      if (!await appHashSyncService.hashesDue(blockHeight)) return;
    } catch (error) {
      log.error(`AppSyncOrchestrator - Hash retry failed: ${error.message}`);
      return;
    }
    if (this.#syncInProgress) return;
    this.#syncInProgress = true;
    try {
      const result = await appHashSyncService.syncMissingHashes({ currentHeight: this.#lastBlockHeight });
      log.info(`AppSyncOrchestrator - Hash retry: ${result.resolved} resolved, ${result.missing} remaining`);
    } catch (error) {
      log.error(`AppSyncOrchestrator - Hash retry failed: ${error.message}`);
    } finally {
      this.#syncInProgress = false;
    }
  }

  async #runInitialSync() {
    if (this.#syncInProgress) return;
    if (!this.#canSendMessages) {
      log.info('AppSyncOrchestrator - Sync deferred, waiting for message capability');
      return;
    }
    log.info('AppSyncOrchestrator - Sync started');
    log.info('AppSyncOrchestrator - Starting initial hash sync');
    await this.#runHashSync();
    this.#checkReadiness();
  }

  async #checkVersionUpgrade() {
    if (!this.#fluxVersion) return;
    try {
      const db = dbHelper.databaseConnection();
      const database = db.db(config.database.local.database);
      const marker = await dbHelper.findOneInDatabase(database, startupCollection, { _id: 'hashSyncVersion' });
      if (!marker || marker.version !== this.#fluxVersion) {
        const resetCount = await appHashSyncService.resetHashSyncForUpgrade(this.#lastBlockHeight);
        log.info(`AppSyncOrchestrator - Version upgrade to ${this.#fluxVersion}, reset ${resetCount} hash sync entries`);
      }
      this.#upgradeResetDone = true;
    } catch (error) {
      log.error(`AppSyncOrchestrator - Version upgrade check failed: ${error.message}`);
    }
  }

  async #writeVersionMarker() {
    if (!this.#fluxVersion || !this.#upgradeResetDone) return;
    try {
      const db = dbHelper.databaseConnection();
      const database = db.db(config.database.local.database);
      await dbHelper.findOneAndUpdateInDatabase(
        database, startupCollection,
        { _id: 'hashSyncVersion' },
        { $set: { version: this.#fluxVersion } },
        { upsert: true },
      );
    } catch (error) {
      log.error(`AppSyncOrchestrator - Failed to update hashSyncVersion marker: ${error.message}`);
    }
  }

  async #runHashSync() {
    if (this.#syncInProgress) return;
    this.#syncInProgress = true;
    try {
      this.#hashSyncAttempts += 1;
      if (!this.#upgradeResetDone) await this.#checkVersionUpgrade();
      const result = await appHashSyncService.syncMissingHashes({ currentHeight: this.#lastBlockHeight });
      if (result.missing > 0) {
        log.warn(`AppSyncOrchestrator - Hash sync has ${result.missing} unresolvable hashes, proceeding`);
      } else {
        log.info('AppSyncOrchestrator - Hash sync complete');
      }
      this.#hashSyncComplete = true;
      await this.#writeVersionMarker();
      await this.#rebuildDb();
      fluxEventBus.publish('hashSync:complete', { attempt: this.#hashSyncAttempts, missing: result.missing });
    } catch (error) {
      log.error(`AppSyncOrchestrator - Hash sync failed (attempt ${this.#hashSyncAttempts}/${HASH_SYNC_MAX_RETRIES}): ${error.message}`);
      const willRetry = this.#hashSyncAttempts < HASH_SYNC_MAX_RETRIES;
      fluxEventBus.publish('hashSync:failed', { attempt: this.#hashSyncAttempts, maxRetries: HASH_SYNC_MAX_RETRIES, willRetry, error: error.message });
      if (willRetry) {
        log.info(`AppSyncOrchestrator - Scheduling hash sync retry in ${HASH_SYNC_RETRY_MS / 1000}s`);
        this.#hashSyncRetryTimer = setTimeout(() => {
          this.#hashSyncRetryTimer = null;
          this.#runHashSync().then(() => this.#checkReadiness());
        }, HASH_SYNC_RETRY_MS);
      } else {
        log.warn('AppSyncOrchestrator - Hash sync retries exhausted, falling back to block timer and block-driven hash retries');
        this.#hashSyncGaveUp = true;
      }
    } finally {
      this.#syncInProgress = false;
    }
  }

  async #rebuildDb() {
    try {
      await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.APPSYNC_BEFORE_REBUILD);
      log.info('AppSyncOrchestrator - Rebuilding globalAppsInformation');
      await registryManager.reindexGlobalAppsInformation();
      if (!globalState.localDatabase.ready) {
        this.#appDatabaseStale('Rebuilt while the local database does not answer; synced again once it answers', { resyncing: true });
        return;
      }
      globalState.appDatabaseSynced.open('synced');
      this.#dbRebuilt = true;
      log.info('AppSyncOrchestrator - DB ready');
      this.#reconcile();
    } catch (error) {
      log.error(`AppSyncOrchestrator - DB rebuild failed: ${error.message}`);
    }
  }

  /**
   * Whether this node has heard a stream, with its peer set up, for the
   * stream's lifetime (utils/syncStreams listenMinutes).
   *
   * Every sender of a live message in the stream has had to send it at least
   * once in that time, so what this node holds is all of it, whether or not the
   * stream was ever synced. The messages have to have been able to ARRIVE for
   * that to be true, which is why the counter behind it only advances while the
   * peer threshold is met (#onBlocksProcessed) and is zeroed when it is lost
   * (#onPeersDegraded): CONTINUOUS minutes with peers, not minutes of uptime.
   *
   * One value per stream, enterprise or not. This is how long before a node
   * assumes it knows a stream, and a node cannot be given information it has
   * not received.
   * @param {string} stream
   * @returns {boolean}
   */
  #heardFor(stream) {
    if (LOG_STREAMS.includes(stream)) return false;
    return this.#blocksSinceSyncStarted >= listenMinutes(stream) * BLOCKS_PER_MINUTE;
  }

  /**
   * Holds the log streams while the session log has not started.
   *
   * Before the chain reaches `sessionRevocationsFromHeight` no node records a
   * revocation or an app instruction, so both logs are empty everywhere and a node
   * holds all of them; with the height unset they never start. A node with its peer
   * set up holds them from then on by hearing every entry, until its peer set goes:
   * once the height is set, only when it sees a block below the height as the
   * chain's tip while confirmed on chain (so its daemon is at the network's tip). A
   * node that starts after the height syncs them instead.
   * @param {number|null} height the tip block just processed, null when none was
   * @returns {void}
   */
  #holdLogBeforeItStarts(height) {
    const unheld = LOG_STREAMS.filter((stream) => !this.#streams[stream].synced);
    if (!unheld.length || !this.#peersReady) return;
    const from = config.sessionRevocationsFromHeight;
    if (Number.isSafeInteger(from) && (!this.#canSendMessages || height === null || height >= from)) return;
    unheld.forEach((stream) => {
      const sync = this.#streams[stream];
      sync.synced = true;
      sync.requests.settleAll('timedOut');
      fluxEventBus.publish('ephemeralSync:streamComplete', { syncType: stream, completions: 0, held: true });
    });
    log.info(Number.isSafeInteger(from)
      ? `AppSyncOrchestrator - the session log starts above block ${height}, so this node holds all of ${unheld.join(' and ')}`
      : `AppSyncOrchestrator - this network has no session log, so this node holds all of ${unheld.join(' and ')}`);
    this.#publishStreamCompleteness();
    if (this.#allStreamsSynced()) fluxEventBus.publish('ephemeralSync:allComplete', this.#completionCounts());
  }

  /**
   * Whether this node holds everything still alive in a stream: synced it, or
   * heard it for its lifetime. Pending registrations heard that long count once
   * what was held for the registry has been checked.
   * @param {string} stream
   * @returns {boolean}
   */
  #isStreamComplete(stream) {
    if (this.#streams[stream].synced) return true;
    if (!this.#heardFor(stream)) return false;
    if (stream !== 'apptemp') return true;
    this.#timerHoldChecked ||= tempMessageHold.isEmpty();
    return this.#timerHoldChecked;
  }

  #spawnerStreamsComplete() {
    return SPAWNER_STREAMS.every((stream) => this.#isStreamComplete(stream));
  }

  // The spawner's streams heard for their lifetimes stand in for the hash sync
  // and registry rebuild the node never completed.
  #isBlockTimerExpired() {
    return SPAWNER_STREAMS.every((stream) => this.#heardFor(stream));
  }

  /**
   * Mirror each stream's completeness where the sync responder and the route
   * guards read it.
   *
   * Called wherever an input to #isStreamComplete moves, so the values never
   * disagree with the rule. A peer asking this node for a stream gets a refusal
   * while the stream is incomplete, because an empty answer from a node that
   * does not yet know is indistinguishable from an empty answer from one that
   * does - and the asker counts both as a delivered stream.
   * @returns {void}
   */
  #publishStreamCompleteness() {
    STREAMS.forEach((stream) => globalState.setSyncStreamComplete(stream, this.#isStreamComplete(stream)));
  }

  async #checkReadiness() {
    if (this.#state !== STATES.SYNCING && this.#state !== STATES.RESYNCING) return;
    if (!this.#explorerSynced) return;

    const blockTimerExpired = this.#isBlockTimerExpired();
    if (!this.#hashSyncComplete && !blockTimerExpired) return;
    if (!this.#dbRebuilt && !blockTimerExpired) return;

    // Block timer fired but hash sync / DB rebuild never completed — rebuild from whatever data we have
    if (blockTimerExpired && !this.#dbRebuilt) {
      // Never beside a hash sync: one storing messages while the registry is unbuilt
      // leaves their rows to this build, which would miss any stored after it read
      // the log. A build that has to wait is asked again on the next block.
      if (this.#syncInProgress) return;
      this.#syncInProgress = true;
      try {
        await this.#rebuildDb();
      } finally {
        this.#syncInProgress = false;
      }
      if (!this.#dbRebuilt) return;
    }

    if (!this.#spawnerStreamsComplete()) return;

    if (!this.#canSendMessages) return;

    this.#setState(STATES.READY);
    log.info('AppSyncOrchestrator - All readiness conditions met');
  }

  onMessageCapabilityChange(capable) {
    const prev = this.#canSendMessages;
    this.#canSendMessages = capable;
    if (prev === capable) return;
    if (capable) {
      log.info('AppSyncOrchestrator - Message capability gained');
      if (this.#explorerSynced && !this.#hashSyncComplete) {
        this.#runInitialSync();
      } else {
        this.#checkReadiness();
      }
    } else {
      log.info('AppSyncOrchestrator - Message capability lost');
      if (this.#state === STATES.READY) {
        this.#setState(STATES.SYNCING);
        log.warn('AppSyncOrchestrator - Readiness lost (message capability), pausing spawner');
      }
    }
  }

  // Each announcement waits for boot to decide the installed apps itself
  // (peerNotification), and no longer.
  #startAppRunningBroadcast() {
    if (this.#broadcastStarted) return;
    this.#broadcastStarted = true;
    log.info('AppSyncOrchestrator - App running broadcast started');
    peerNotification.startBroadcasting();
  }

  get bootContext() {
    return this.#bootContext;
  }

  set bootContext(ctx) {
    this.#bootContext = ctx;
  }

  static async readBootContext() {
    try {
      const db = dbHelper.databaseConnection();
      const database = db.db(config.database.local.database);
      const heartbeat = await dbHelper.findOneInDatabase(database, startupCollection, { _id: 'heartbeat' });

      let currentBootId = null;
      try {
        const bootIdPath = config.system.bootIdPath ?? '/proc/sys/kernel/random/boot_id';
        currentBootId = (await fs.readFile(bootIdPath, 'utf8')).trim();
      } catch (err) {
        log.warn(`Failed to read boot_id: ${err.message}, assuming machine rebooted`);
      }

      const machineRebooted = !currentBootId || !heartbeat || heartbeat.machineBootId !== currentBootId;
      const downtimeMs = heartbeat ? Date.now() - heartbeat.lastAlive : Infinity;
      // True only when the previous process recorded 'sigterm': it stopped for a
      // machine shutdown or reboot, told its peers (fluxnodesigterm) and shortened
      // its own locations to ABSENCE_GRACE_MS. A stop of the service alone exits
      // without recording a reason, so a clean restart reads false here.
      const cleanShutdown = heartbeat?.shutdownReason === 'sigterm';

      const ctx = {
        machineRebooted,
        downtimeMs,
        cleanShutdown,
        currentBootId,
        firstBoot: !heartbeat,
      };

      log.info(`Boot context: machineRebooted=${machineRebooted} downtime=${Math.round(downtimeMs / 1000)}s cleanShutdown=${cleanShutdown} firstBoot=${!heartbeat}`);
      return ctx;
    } catch (error) {
      // Unread is neither a first boot nor a long absence: how long the node was down is
      // unknown, so whether its locations expired is decided app by app.
      log.error(`Failed to read boot context: ${error.message}`);
      return {
        unreadable: true, machineRebooted: true, downtimeMs: null, cleanShutdown: false, currentBootId: null, firstBoot: false,
      };
    }
  }

  #startHeartbeat() {
    // The reason the previous process stopped is its own: cleared by the first heartbeat
    // that lands, so a crash of this one never reads as that stop.
    let shutdownReasonCleared = false;
    const writeHeartbeat = async () => {
      try {
        const db = dbHelper.databaseConnection();
        const database = db.db(config.database.local.database);
        const update = { $set: { lastAlive: Date.now() } };
        if (this.#bootContext?.currentBootId) {
          update.$set.machineBootId = this.#bootContext.currentBootId;
        }
        if (!shutdownReasonCleared) update.$unset = { shutdownReason: '' };
        await dbHelper.findOneAndUpdateInDatabase(database, startupCollection, { _id: 'heartbeat' }, update, { upsert: true });
        shutdownReasonCleared = true;
      } catch (error) {
        log.error(`Heartbeat write failed: ${error.message}`);
      }
    };
    writeHeartbeat();
    this.#heartbeatInterval = setInterval(writeHeartbeat, config.system.heartbeatIntervalMs ?? 30000);
  }

  /**
   * Records why this process is stopping, for the next boot to read. Made on the
   * quick client, so a stalled database holds the shutdown for at most
   * config.database.quickCallTimeoutMs.
   * @param {string} reason
   * @returns {Promise<void>}
   */
  static async writeShutdownReason(reason) {
    try {
      const db = dbHelper.databaseConnection();
      if (!db) return;
      const database = dbHelper.onQuickClient(db.db(config.database.local.database));
      await dbHelper.findOneAndUpdateInDatabase(
        database,
        config.database.local.collections.nodeStartupTracker,
        { _id: 'heartbeat' },
        { $set: { shutdownReason: reason } },
        { upsert: true },
      );
    } catch (error) {
      log.error(`Failed to write shutdown reason: ${error.message}`);
    }
  }

  /**
   * Tear the orchestrator down, and do not return until it is torn down.
   *
   * Async because the announcement loop's stop waits for the cycle in flight:
   * a teardown that returns while that cycle is still running leaves it to
   * finish against services this method has already taken apart.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this.#started = false;
    if (running === this) running = null;
    if (this.#heartbeatInterval) {
      clearInterval(this.#heartbeatInterval);
      this.#heartbeatInterval = null;
    }
    if (this.#ephemeralSyncHandler) {
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_COMPLETE, this.#ephemeralSyncHandler);
    }
    if (this.#ephemeralProgressHandler) {
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_PROGRESS, this.#ephemeralProgressHandler);
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_BUSY, this.#ephemeralBusyHandler);
    }
    if (this.#ephemeralRefusedHandler) {
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_REFUSED, this.#ephemeralRefusedHandler);
    }
    if (this.#ephemeralUnverifiedHandler) {
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_UNVERIFIED, this.#ephemeralUnverifiedHandler);
      appSyncEvents.removeListener(EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, this.#ephemeralWriteFailedHandler);
    }
    if (this.#hashCheckRequestedHandler) {
      appSyncEvents.removeListener(EVENTS.HASH_CHECK_REQUESTED, this.#hashCheckRequestedHandler);
    }
    if (this.#blockReceivedHandler) {
      this.#blockEmitter.removeListener('blocksProcessed', this.#blockReceivedHandler);
    }
    if (this.#peerThresholdHandler) {
      this.#offPeerEvent('peerThresholdReached', this.#peerThresholdHandler);
    }
    this.#stopLocalDatabaseWatch?.();
    this.#stopLocalDatabaseWatch = null;
    this.#stopDroppedWatch?.();
    this.#stopDroppedWatch = null;
    if (this.#peersBelowHandler) {
      this.#offPeerEvent('peersBelowThreshold', this.#peersBelowHandler);
    }
    if (this.#peerConnectedHandler) {
      this.#offPeerEvent('peerConnected', this.#peerConnectedHandler);
    }
    if (this.#peerDisconnectedHandler) {
      this.#offPeerEvent('peerDisconnected', this.#peerDisconnectedHandler);
    }
    STREAMS.forEach((stream) => this.#streams[stream].requests.discardAll());
    await peerNotification.stopBroadcasting();
    this.#broadcastStarted = null;
    if (this.#syncTimeout) {
      clearTimeout(this.#syncTimeout);
      this.#syncTimeout = null;
    }
    if (this.#hashSyncRetryTimer) {
      clearTimeout(this.#hashSyncRetryTimer);
      this.#hashSyncRetryTimer = null;
    }
    // Completeness belongs to a running orchestrator. It is this node's claim to
    // know each stream, and the responders and route guards read it - so leaving
    // it set serves a survey drawn from state nothing is maintaining any more.
    STREAMS.forEach((stream) => globalState.setSyncStreamComplete(stream, false));
  }
}

// The state this node's running orchestrator is in now, where its state-sync attempt
// stands, which streams it holds all of, and whether its app registry is built
// (globalState.appDatabase.ready, which admitting an app message needs) - harness-only,
// see fluxEventBus.js.
fluxEventBus.snapshot('orchestrator', () => ({
  state: globalState.appSyncState,
  attempt: running?.syncAttempt() ?? null,
  heardBlocks: running?.heardBlocks() ?? null,
  completeStreams: STREAMS.filter((stream) => globalState.isSyncStreamComplete(stream)),
  appDatabase: globalState.appDatabase.ready,
}));

module.exports = { AppSyncOrchestrator, STATES };
