const crypto = require('node:crypto');
const { EventEmitter } = require('events');
const config = require('config');
const log = require('../../lib/log');
const { callerAddress } = require('./apiSocket');
const serviceHelper = require('../serviceHelper');
const {
  FluxPeerSocket, CLOSE_CODES, PEER_SOURCE, DIRECTION, FLUX_VERSION, FLUX_CAPABILITIES,
  EPHEMERAL_HEADER, EPHEMERAL_PROOF_PURPOSE, EPHEMERAL_FRAME,
} = require('./FluxPeerSocket');
const { DEFAULT_API_PORT, compareSocketAddresses } = require('./socketAddressUtils');
const peerCodec = require('./peerCodec');
const fluxEventBus = require('./fluxEventBus');
const { AsyncGate } = require('./asyncGate');

const UNSTABLE_DISCONNECT_THRESHOLD = 5;
const UNSTABLE_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
const HISTORY_BUFFER_SIZE = 1000;
const PEER_EXCHANGE_MAX_PEERS = 60;
const PEER_TOPOLOGY_MAX_REPORTERS = 100;
const PEER_UPDATE_DEBOUNCE_MS = 2000;
// The temporary connections one signing key holds open to this node at once. A
// key signs for every node its operator runs, so each node it opens from has a
// slot of its own, up to this many.
const EPHEMERAL_PER_SIGNER = 4;
// What a temporary connection may send before its opener has proven itself: its
// question, at most 500 hashes, and little else.
const PROOF_QUEUE_MAX_FRAMES = 4;
const PROOF_QUEUE_MAX_BYTES = 64 * 1024;
const allowedPortsSet = new Set(config.server.allowedPorts);

function isValidPeerKey(key) {
  if (typeof key !== 'string') return false;
  const colon = key.lastIndexOf(':');
  if (colon === -1) return false;
  if (!allowedPortsSet.has(+key.substring(colon + 1))) return false;
  return !serviceHelper.isNonRoutableAddress(key.substring(0, colon));
}

// Reverse lookup: code number → enum name
const CLOSE_CODE_NAMES = Object.freeze(
  Object.fromEntries(Object.entries(CLOSE_CODES).map(([name, code]) => [code, name])),
);

// Only for peers whose build cannot refuse a sync request. Deleted with the
// last of them, along with the branch in getEligibleSyncPeers.
const LEGACY_MIN_PEER_UPTIME_SECONDS = config.fluxapps.appSyncMinPeerUptime ?? 7500;

class FluxPeerManager extends EventEmitter {
  static CONNECTION_BACKOFF_MS = config.fluxapps.connectionBackoffMs ?? [2 * 60000, 5 * 60000, 10 * 60000, 15 * 60000];

  /** @type {Map<string, FluxPeerSocket>} */
  #peers = new Map();

  // Open while this node holds enough peers to sync the app database from: opened
  // when the peers it holds reach appSyncPeerThreshold, closed when they fall below
  // appSyncDegradedThreshold (#aboveThreshold). Between the two it keeps its state.
  peers = new AsyncGate('peers');
  // Open while this node holds the network: at least appSyncDegradedThreshold peers,
  // enough for what it sends to reach the network. A different fact from `peers`: a
  // node can be heard long before it holds enough peers to sync from. Its grace,
  // given where the node's absence is known (serviceManager), confirms the network
  // lost.
  network = new AsyncGate('network');
  // Keys whose joined peer a new connection replaced while that connection's link
  // handshake has not settled: still held, so a reconnect moves no threshold.
  /** @type {Set<string>} */
  #replacing = new Set();
  /** @type {Map<string, FluxPeerSocket>} */
  #ephemeralPeers = new Map();
  // Temporary connections other nodes opened to this one, oldest first, each with
  // the signer that proved it and the slot it holds.
  /** @type {Map<FluxPeerSocket, {signer: string, slot: string}>} */
  #ephemeralInbound = new Map();
  // Temporary connections whose opener has not yet answered their challenge.
  /** @type {Map<WebSocket, object>} */
  #awaitingProof = new Map();
  /** @type {Set<string>} */
  #inboundKeys = new Set();
  /** @type {Set<string>} */
  #outboundKeys = new Set();
  /** @type {Map<string, {ip: string, port: string, attempts: number, lastAttempt: number}>} */
  #reconnectQueue = new Map();
  /** @type {Map<string, {disconnects: number, firstDisconnect: number}>} */
  #unstableNodes = new Map();
  /** @type {Map<string, number>} "outbound:192.168" → count */
  #ipGroupCounts = new Map();
  /** @type {Map<string, number>} "outbound:10.0.0.1" → count */
  #uniqueIps = new Map();
  /** @type {Map<string, {attempts: number, lastAttempt: number}>} */
  #failedConnections = new Map();
  /** @type {Map<string, Function>} per peer key, the reconnect dial awaiting that peer's verdict: called to abandon it */
  #awaitingVerdict = new Map();
  /** @type {Set<string>} keys of outbound connections currently being established */
  #pendingConnections = new Set();
  /**
   * Connections whose Arcane link handshake has not settled, by key. Not peers
   * yet: not counted, not broadcast to, no peerConnected. Each is still the
   * connection to its key for every duplicate decision.
   * @type {Map<string, FluxPeerSocket>}
   */
  #handshaking = new Map();
  /**
   * The deadline each handshaking connection joins at if its link has not settled.
   * @type {Map<FluxPeerSocket, NodeJS.Timeout>}
   */
  #handshakeDeadlines = new Map();
  /** @type {Map<string, number>} reconnect count per peer key, persists across connection cycles */
  #reconnectCounts = new Map();
  /** @type {number} peer count threshold for app sync readiness */
  #syncPeerThreshold;
  /** @type {number} peer count threshold for degraded state */
  #syncDegradedThreshold;
  /** @type {boolean} true when peer count is above syncPeerThreshold */
  #aboveThreshold;
  /**
   * Whether THIS NODE is the reason the peer set is emptying.
   *
   * disconnectAll() drops every peer when confirmation is lost, which crosses
   * the degraded threshold exactly as a network failure does and is not one.
   * The distinction cannot be inferred from acceptingConnections, which is also
   * false before the node has ever been confirmed; it has to be stated. Read by
   * the fall edge below, so a consumer counting peer-set collapses does not
   * count this node's own teardown as one.
   */
  #deliberateTeardown = false;
  /** @type {Map<string, Set<string>>} reporter key → their peer keys */
  #peerTopology = new Map();
  /** @type {Array<function>} topology change listeners */
  #peerExchangeListeners = [];
  /** @type {{ outbound: Set<string>, inbound: Set<string> }} peers added since last update */
  #pendingAdds = { outbound: new Set(), inbound: new Set() };
  /** @type {Set<string>} peers removed since last peerUpdate broadcast */
  #pendingRemoves = new Set();

  /**
   * Whether an arriving app-state sync response is still wanted, asked of
   * whoever owns the outstanding requests.
   *
   * A function rather than a set of keys kept here. The orchestrator issues
   * the requests and holds their deadlines, so it is the only thing that knows
   * whether one is still open; a copy of that here would be a second record of
   * the same fact, maintained by different code and cleared by a different
   * rule. Registered by serviceManager once the orchestrator exists.
   * @type {((peerSocket: FluxPeerSocket) => boolean)|null}
   */
  syncResponseWanted = null;

  syncArrivalWanted = null;

  #ownSocketAddress = null;
  /** @type {ReturnType<typeof setTimeout>|null} debounce timer */
  #peerUpdateTimer = null;
  /** @type {Array<object>} Circular buffer of peer lifecycle events */
  #history = new Array(HISTORY_BUFFER_SIZE); // HISTORY_BUFFER_SIZE
  /** @type {number} Next write position in the ring buffer */
  #historyIndex = 0;
  /** @type {number} Total events recorded (used to know if buffer has wrapped) */
  #historyCount = 0;

  constructor() {
    super();

    this.#syncPeerThreshold = config.fluxapps.appSyncPeerThreshold;
    this.#syncDegradedThreshold = config.fluxapps.appSyncDegradedThreshold;
    // A threshold of zero asks for no peers, so it holds before the first.
    this.#aboveThreshold = this.#syncPeerThreshold === 0;
    if (this.#aboveThreshold) this.peers.open('no peers are asked for');
    this.#readNetwork();

    /**
     * Hash message handlers — set by fluxCommunication.js to break circular dependency.
     * @type {{ handleHashPresent: function, handleHashRequest: function }|null}
     */
    this.hashHandlers = null;

    /**
     * Network health monitor — set by fluxCommunication.js to break circular dependency.
     * @type {import('./NetworkHealthMonitor').NetworkHealthMonitor|null}
     */
    this.networkHealthMonitor = null;

    /**
     * Message dispatch callback — set by fluxCommunication.js to break circular dependency.
     * @type {function(object, FluxPeerSocket)|null}
     */
    this.messageDispatcher = null;

    /**
     * Sync response dispatch callback — set by fluxCommunication.js.
     * Routes sync response messages directly, bypassing the gossip pipeline.
     * @type {function(object, FluxPeerSocket)|null}
     */
    this.syncResponseDispatcher = null;

    /**
     * Link message dispatch callback - set by fluxCommunication.js. Takes the
     * admission protocol's messages, which arrive only in a frame carrying a
     * valid link MAC.
     * @type {function(object, FluxPeerSocket)|null}
     */
    this.linkMessageDispatcher = null;
    // Whether a link handshake frame verifies, and who takes one that did.
    this.handshakeFrameVerifier = null;
    this.handshakeFrameDispatcher = null;

    /**
     * Starts a connection's Arcane link handshake - set by fluxCommunication.js.
     * Answers a promise that settles when the link authenticates or fails, or
     * null when no handshake applies and the connection joins at once.
     * @type {function(FluxPeerSocket): (Promise<void>|null)|null}
     */
    this.linkHandshake = null;

    /**
     * Number of flux nodes in the network — set by fluxDiscovery.
     * @type {number}
     */
    this.numberOfFluxNodes = 0;
    this.acceptingConnections = false;
  }

  // --- Core CRUD ---

  /**
   * Add a peer connection.
   * @param {WebSocket} ws
   * @param {string} ip
   * @param {string} port
   * @param {object} [options]
   * @param {string} [options.source] - PEER_SOURCE value
   * @param {string[]} [options.remoteCapabilities] - Capabilities advertised by remote
   * @param {number} [options.remoteClockOffsetMs] - Remote clock offset in ms
   * @returns {FluxPeerSocket}
   */
  add(ws, ip, port, options = {}) {
    const key = `${ip}:${String(port)}`;
    const existing = this.#peers.get(key);
    if (existing) {
      log.warn(`Replacing existing ${existing.direction} peer ${key}`);
      // Detach old handlers so its onclose doesn't remove the new peer
      existing.detachHandlers();
      try { existing.ws.close(CLOSE_CODES.DUPLICATE_PEER, 'replaced'); } catch (_e) { /* noop */ }
      this.#removeTracking(existing);
      // A CONNECTION ENDED HERE, and it used to end in silence. The address
      // stays in the map and the count does not move, so nothing that watches
      // membership can see it - but a request written into that socket is as
      // dead as one whose peer went away, and the only thing that told anyone
      // was a sweep looking for connection ids that had changed underneath it.
      this.emit('peerDisconnected', existing.key, existing.connectionId);
    }
    const peer = new FluxPeerSocket(ws, ip, String(port), this);
    peer.source = options.source || PEER_SOURCE.INBOUND;
    if (Array.isArray(options.remoteCapabilities) && options.remoteCapabilities.length) {
      peer.remoteCapabilities = new Set(options.remoteCapabilities);
      log.info(`Peer ${peer.key} capabilities: ${options.remoteCapabilities.join(', ')}`);
    }
    if (typeof options.remoteClockOffsetMs === 'number' && !Number.isNaN(options.remoteClockOffsetMs)) {
      peer.remoteClockOffsetMs = options.remoteClockOffsetMs;
    }
    if (typeof options.remoteVersion === 'string' && options.remoteVersion) {
      peer.remoteVersion = options.remoteVersion;
    }
    if (typeof options.remoteFluxUptime === 'number' && !Number.isNaN(options.remoteFluxUptime)) {
      peer.remoteFluxUptime = options.remoteFluxUptime;
    }
    const handshaking = this.#handshaking.get(key);
    if (handshaking) this.#dropHandshaking(handshaking, CLOSE_CODES.DUPLICATE_PEER, 'replaced');
    const replacing = this.#replacing.delete(key) || Boolean(existing);

    // Between two Arcane nodes a connection joins once its link handshake has
    // settled, so nothing that acts on a peer joining sees a link whose trust is
    // not yet known. A failed or timed-out handshake joins it unauthenticated.
    const settled = this.linkHandshake?.(peer) ?? null;
    if (!settled) return this.#register(peer, Boolean(existing), options.source);
    peer.handshaking = true;
    this.#handshaking.set(key, peer);
    if (replacing) this.#replacing.add(key);
    this.#handshakeDeadlines.set(peer, setTimeout(() => this.#settleHandshake(peer, Boolean(existing), options.source), config.fluxapps.linkHandshakeDeadlineMs));
    settled.catch((error) => log.error(error)).finally(() => {
      this.#settleHandshake(peer, Boolean(existing), options.source);
    });
    return peer;
  }

  /**
   * A handshaking connection's link has settled, or its deadline passed: it joins.
   * @param {FluxPeerSocket} peer
   * @param {boolean} replaced Whether it replaced a connection to its key.
   * @param {string} [source]
   * @private
   */
  #settleHandshake(peer, replaced, source) {
    this.#clearHandshakeDeadline(peer);
    if (this.#handshaking.get(peer.key) !== peer) return;
    this.#handshaking.delete(peer.key);
    this.#replacing.delete(peer.key);
    peer.handshaking = false;
    this.#register(peer, replaced, source);
    peer.flushQueuedFrames();
  }

  /**
   * @param {FluxPeerSocket} peer
   * @private
   */
  #clearHandshakeDeadline(peer) {
    clearTimeout(this.#handshakeDeadlines.get(peer));
    this.#handshakeDeadlines.delete(peer);
  }

  /**
   * Close a handshaking connection that never joined: nothing to untrack, no
   * event, no reconnect.
   * @param {FluxPeerSocket} peer
   * @param {number} code
   * @param {string} reason
   * @private
   */
  #dropHandshaking(peer, code, reason) {
    this.#clearHandshakeDeadline(peer);
    this.#handshaking.delete(peer.key);
    peer.detachHandlers();
    try { peer.ws.close(code, reason); } catch (_e) { /* noop */ }
  }

  /**
   * Inbound connections whose link handshake has not settled.
   * @returns {number}
   * @private
   */
  #handshakingInboundCount() {
    let count = 0;
    this.#handshaking.forEach((peer) => { if (peer.direction === DIRECTION.INBOUND) count += 1; });
    return count;
  }

  /**
   * A handshaking connection closed before it joined.
   * @param {FluxPeerSocket} peer
   */
  removeHandshaking(peer) {
    this.#clearHandshakeDeadline(peer);
    if (this.#handshaking.get(peer.key) !== peer) return;
    this.#handshaking.delete(peer.key);
    // A replacement that never joined: the peer it replaced is gone.
    if (this.#replacing.delete(peer.key)) this.#readDegraded();
  }

  /**
   * The connection held to a key, joined or still handshaking - what every
   * duplicate decision weighs a new connection against.
   * @param {string} key
   * @returns {FluxPeerSocket|undefined}
   */
  connectionTo(key) {
    return this.#peers.get(key) ?? this.#handshaking.get(key);
  }

  /**
   * Join a connection to the peer set.
   * @param {FluxPeerSocket} peer
   * @param {boolean} replaced Whether it replaced a connection to its key.
   * @param {string} [source]
   * @returns {FluxPeerSocket}
   * @private
   */
  #register(peer, replaced, source) {
    const { key, ip, port } = peer;
    if (replaced || source === PEER_SOURCE.RECONNECT) {
      this.#reconnectCounts.set(key, (this.#reconnectCounts.get(key) || 0) + 1);
    }
    const { direction } = peer;
    this.#peers.set(peer.key, peer);
    if (direction === DIRECTION.INBOUND) {
      this.#inboundKeys.add(peer.key);
    } else {
      this.#outboundKeys.add(peer.key);
      // Successful outbound connection — clear from reconnect queue
      this.#reconnectQueue.delete(peer.key);
    }
    // Track IP group and unique IP for diversity checks
    const groupKey = `${direction}:${FluxPeerManager.getIpGroup(ip)}`;
    this.#ipGroupCounts.set(groupKey, (this.#ipGroupCounts.get(groupKey) || 0) + 1);
    const ipKey = `${direction}:${ip}`;
    this.#uniqueIps.set(ipKey, (this.#uniqueIps.get(ipKey) || 0) + 1);
    // Successful connection — clear from failed connections and pending
    this.#failedConnections.delete(peer.key);
    this.#pendingConnections.delete(peer.key);
    this.#recordEvent({
      event: 'connected',
      ip,
      port: String(port),
      direction,
      source: peer.source,
    });
    // Peer exchange: send our full list to new peer, notify others about the addition.
    // A peer that dialed this one as a reconnect takes this node's first frame on
    // the connection as its word that it kept the dial (#awaitReconnectVerdict):
    // this one when the connection joins at once, the link nonce when it
    // handshakes first.
    this.sendPeerExchange(peer);
    const dirSet = peer.direction === DIRECTION.OUTBOUND ? this.#pendingAdds.outbound : this.#pendingAdds.inbound;
    dirSet.add(peer.key);
    this.#pendingRemoves.delete(peer.key);
    this.#schedulePeerUpdate();
    if (this.networkHealthMonitor) this.networkHealthMonitor.recordConnect();
    fluxEventBus.publish('peers:added', { ip, port: String(port), direction, outbound: this.#outboundKeys.size, inbound: this.#inboundKeys.size, total: this.#peers.size });
    // Every connection, not just the one that crosses the threshold. The
    // threshold is a latched edge and is cleared only below the DEGRADED level,
    // so once it has fired it says nothing further about a pool that has since
    // lost a member. A listener that has to top a pool of peers back up needs
    // to hear about the peer that could fill it.
    //
    // Named for what it is. This fires for every connection established,
    // including one replacing a dead socket at an address already held - where
    // no peer was added and the count did not move. Its counterpart is
    // peerDisconnected, and both name the connection rather than the address,
    // because a request lives in a connection.
    //
    // BEFORE the threshold edge below, so a listener reacting to the edge sees a
    // set whose newest member has already been handled. The reverse order says
    // "your peer set is complete" while withholding the peer that completed it,
    // and a listener that starts work per connection then has one connection's
    // worth of it unstarted at the moment it is told the set is full.
    this.emit('peerConnected', peer.key, peer.connectionId);
    this.#readNetwork();
    if (!this.#aboveThreshold && this.#heldCount() >= this.#syncPeerThreshold) {
      this.#aboveThreshold = true;
      this.peers.open(`${this.#heldCount()} peers held, the threshold ${this.#syncPeerThreshold}`);
      this.emit('peerThresholdReached', this.#peers.size);
      fluxEventBus.publish('peers:thresholdReached', { count: this.#peers.size, threshold: this.#syncPeerThreshold });
    }
    return peer;
  }

  /**
   * The peers this node holds: joined, and replacements of joined peers whose
   * link handshake has not settled.
   * @returns {number}
   * @private
   */
  #heldCount() {
    return this.#peers.size + this.#replacing.size;
  }

  /**
   * Opens or closes `network` by the peers held now.
   * @private
   */
  #readNetwork() {
    const held = this.#heldCount();
    if (held >= this.#syncDegradedThreshold) this.network.open(`${held} peers held, at least ${this.#syncDegradedThreshold}`);
    else this.network.close(`${held} peers held, below ${this.#syncDegradedThreshold}`);
  }

  /**
   * The lower edge: the peers held fell below appSyncDegradedThreshold.
   * @private
   */
  #readDegraded() {
    this.#readNetwork();
    const held = this.#heldCount();
    if (!this.#aboveThreshold || held >= this.#syncDegradedThreshold) return;
    this.#aboveThreshold = false;
    this.peers.close(`${held} peers held, below ${this.#syncDegradedThreshold}`);
    // WHY it fell, not only that it did. Every listener needs the edge - the
    // orchestrator's readiness budget has to reset whatever emptied the set -
    // but a listener judging the node's stability must not count a teardown
    // this node performed on itself.
    this.emit('peersBelowThreshold', this.#peers.size, { deliberate: this.#deliberateTeardown });
    fluxEventBus.publish('peers:belowThreshold', {
      count: this.#peers.size,
      threshold: this.#syncDegradedThreshold,
      deliberate: this.#deliberateTeardown,
    });
  }

  /**
   * Remove a peer by key. Single cleanup path.
   * @param {string} key - ip:port
   * @param {number} [closeCode] - WebSocket close code, used to decide reconnect behavior
   * @returns {FluxPeerSocket|null}
   */
  remove(key, closeCode) {
    const peer = this.#peers.get(key);
    if (!peer) return null;

    this.#removeTracking(peer);

    // Clean up peer exchange topology and notify others
    this.#peerTopology.delete(key);
    this.#pendingRemoves.add(key);
    this.#pendingAdds.outbound.delete(key);
    this.#pendingAdds.inbound.delete(key);
    this.#schedulePeerUpdate();

    // Track disconnect for unstable node detection and network health. A link
    // closed for not being an Arcane one says nothing about either.
    if (closeCode !== CLOSE_CODES.NOT_ARCANE_LINK) {
      this.trackDisconnect(peer.ip, peer.port);
      if (this.networkHealthMonitor) this.networkHealthMonitor.recordDisconnect(peer.connectedAt, closeCode);
    }
    if (peer.link?.authenticated) this.noteAuthenticatedLinkLost(key);

    // Queue outbound peers for reconnection only on unexpected disconnections.
    // Whitelist: only reconnect for dead connections, capacity rejections,
    // and standard WebSocket closes (network failures, crashes).
    if (peer.direction === DIRECTION.OUTBOUND && FluxPeerManager.shouldReconnect(closeCode)) {
      this.queueReconnect(peer.ip, peer.port);
    }

    const now = Date.now();
    this.#recordEvent({
      event: 'disconnected',
      ip: peer.ip,
      port: peer.port,
      direction: peer.direction,
      source: peer.source,
      closeCode: closeCode || null,
      closeCodeName: CLOSE_CODE_NAMES[closeCode] || null,
      duration: now - peer.connectedAt,
      latency: peer.latency,
      missedPongs: peer.missedPongs,
      messagesReceived: peer.messagesReceived,
      messagesSent: peer.messagesSent,
      bytesReceived: peer.bytesReceived,
      bytesSent: peer.bytesSent,
    });

    log.info(`Connection ${key} removed from peerManager (${peer.direction}, code: ${closeCode})`);
    fluxEventBus.publish('peers:removed', { ip: peer.ip, port: peer.port, direction: peer.direction, closeCode: closeCode || null, outbound: this.#outboundKeys.size, inbound: this.#inboundKeys.size, total: this.#peers.size });
    this.#readDegraded();
    // The counterpart of peerConnected. A listener waiting on this peer for an
    // answer now knows the answer is never coming, which is a fact rather than
    // something to be inferred from a deadline passing.
    this.emit('peerDisconnected', key, peer.connectionId);
    return peer;
  }

  /**
   * Remove tracking data for a peer without triggering reconnect logic.
   * Used by both remove() and add() (when replacing an existing peer).
   * @param {FluxPeerSocket} peer
   * @private
   */
  #removeTracking(peer) {
    this.#peers.delete(peer.key);
    this.#inboundKeys.delete(peer.key);
    this.#outboundKeys.delete(peer.key);
    // A reconnect dial awaiting its verdict contests this connection, and goes with it.
    this.#awaitingVerdict.get(peer.key)?.(CLOSE_CODES.DEAD_CONNECTION, 'The connection it contested is gone');

    // Decrement IP group and unique IP tracking
    const groupKey = `${peer.direction}:${FluxPeerManager.getIpGroup(peer.ip)}`;
    const groupCount = (this.#ipGroupCounts.get(groupKey) || 1) - 1;
    if (groupCount <= 0) this.#ipGroupCounts.delete(groupKey);
    else this.#ipGroupCounts.set(groupKey, groupCount);
    const ipKey = `${peer.direction}:${peer.ip}`;
    const ipCount = (this.#uniqueIps.get(ipKey) || 1) - 1;
    if (ipCount <= 0) this.#uniqueIps.delete(ipKey);
    else this.#uniqueIps.set(ipKey, ipCount);
  }

  /**
   * Retire a peer this node has decided to drop.
   *
   * Membership of the peer map is this node's own account of who it peers with, so a
   * decision to drop a peer takes effect here rather than when the remote gets round to
   * answering. The close frame still goes out first, because the code it carries is what
   * tells the remote whether to reconnect; the socket then finishes closing, or not, on
   * its own time with nothing depending on it.
   *
   * The alternative - waiting for onclose - makes the count that drives the degraded
   * threshold a function of the remote's cooperation. A peer that never answers stays
   * counted until ws destroys the socket 30 seconds later, and neither route out of the
   * map can reach it in the meantime: onclose has not fired, and ping() skips a socket
   * that is not OPEN, so the missed-pong path cannot fire either.
   *
   * @param {string} key
   * @param {number} [closeCode]
   * @param {string} [reason]
   * @returns {FluxPeerSocket|null} the peer removed, or null if it was not held
   */
  evict(key, closeCode, reason) {
    const peer = this.#peers.get(key);
    if (!peer) return null;
    try { peer.close(closeCode, reason); } catch (_e) { /* noop */ }
    // After this the socket can neither deliver a frame nor call remove() a second time.
    peer.detachHandlers();
    return this.remove(key, closeCode);
  }

  disconnectAll() {
    this.acceptingConnections = false;
    const count = this.#evictAll(CLOSE_CODES.NODE_UNCONFIRMED, 'node unconfirmed');
    log.info(`Disconnected all ${count} peers, no longer accepting connections`);
  }

  /**
   * Drop every connection and go on accepting new ones: the teardown for a node
   * whose public address moved. Every connection it holds was made to its old
   * address and carries nothing now, but each would otherwise stay counted until
   * its pings go unanswered. Emptying the set also re-arms peerThresholdReached,
   * so the edge next fires on peers that reached this node where it is now.
   * @returns {number} how many peers were dropped
   */
  dropAllConnections() {
    const count = this.#evictAll(CLOSE_CODES.DEAD_CONNECTION, 'address moved');
    log.info(`Dropped all ${count} peers, still accepting connections`);
    return count;
  }

  /**
   * Drops the peers this node dialled, so they re-dial it and learn its new port. Inbound peers
   * reached a port that is still served.
   * @returns {number} how many peers were dropped
   */
  dropOutboundConnections() {
    const keys = [...this.#outboundKeys];
    keys.forEach((key) => this.evict(key, CLOSE_CODES.DEAD_CONNECTION, 'port moved'));
    log.info(`Dropped ${keys.length} dialled peers after a port move`);
    return keys.length;
  }

  /**
   * Evict every peer, and abandon every dial awaiting a verdict, with one close
   * code, as a teardown this node made itself.
   * @param {number} closeCode
   * @param {string} reason
   * @returns {number} how many peers were evicted
   */
  #evictAll(closeCode, reason) {
    const count = this.#peers.size;
    // Held across the whole loop, because the fall edge fires from inside it -
    // on whichever eviction takes the count below the degraded threshold - and
    // a flag set only around that one eviction would have to know which it is.
    this.#deliberateTeardown = true;
    try {
      // First, so a waiting dial is told why: an eviction would close it as
      // contesting a connection that is gone.
      for (const abandon of [...this.#awaitingVerdict.values()]) {
        abandon(closeCode, reason);
      }
      // Snapshot the keys: evict() deletes from the map being walked.
      for (const key of [...this.#peers.keys()]) {
        this.evict(key, closeCode, reason);
      }
      for (const peer of [...this.#ephemeralInbound.keys()]) {
        this.#closeEphemeralInbound(peer, closeCode, reason);
      }
      for (const ws of [...this.#awaitingProof.keys()]) {
        this.#awaitingProof.delete(ws);
        try { ws.close(closeCode, reason); } catch (_e) { /* noop */ }
      }
    } finally {
      this.#deliberateTeardown = false;
    }
    return count;
  }

  allowConnections() {
    this.acceptingConnections = true;
    log.info('Now accepting peer connections');
    fluxEventBus.publish('peers:accepting', {});
  }

  /**
   * Add an ephemeral peer. Used for short-lived connections that request
   * specific data and disconnect. Not included in broadcasts, peer exchange,
   * connection limits, or reconnection logic.
   * @param {WebSocket} ws
   * @param {string} ip
   * @param {string} port
   * @param {object} [options]
   * @returns {FluxPeerSocket}
   */
  addEphemeral(ws, ip, port, options = {}) {
    const peer = new FluxPeerSocket(ws, ip, String(port), this);
    peer.source = PEER_SOURCE.EPHEMERAL;
    peer.ephemeral = true;
    if (Array.isArray(options.remoteCapabilities) && options.remoteCapabilities.length) {
      peer.remoteCapabilities = new Set(options.remoteCapabilities);
    }
    if (typeof options.remoteClockOffsetMs === 'number' && !Number.isNaN(options.remoteClockOffsetMs)) {
      peer.remoteClockOffsetMs = options.remoteClockOffsetMs;
    }
    this.#ephemeralPeers.set(peer.key, peer);
    this.#pendingConnections.delete(peer.key);
    log.info(`Ephemeral connection to ${peer.key} established`);
    return peer;
  }

  /**
   * A temporary connection another node opened to ask this one a question, held
   * until its opener proves it is a listed node.
   *
   * The connection is sent a challenge, and nothing it sends is taken until its
   * opener answers with a proof over that challenge, signed by a listed node's key
   * (ephemeralProofVerifier). Its question waits meanwhile, up to
   * PROOF_QUEUE_MAX_FRAMES frames or PROOF_QUEUE_MAX_BYTES bytes; more closes it.
   * At most fluxapps.hashSyncEphemeralInboundMax wait at once. One that does not
   * prove itself is closed with EPHEMERAL_UNPROVEN.
   * @param {WebSocket} ws
   * @param {string} ip
   * @param {string} port
   * @param {object} metadata What its upgrade said of its opener.
   * @private
   */
  #awaitProof(ws, ip, port, metadata) {
    const max = config.fluxapps.hashSyncEphemeralInboundMax;
    if (this.#awaitingProof.size >= max) {
      ws.close(CLOSE_CODES.MAX_CONNECTIONS, `Max number of temporary connections awaiting proof ${max} reached`);
      return;
    }
    const pending = {
      ip, port: String(port), metadata, challenge: crypto.randomBytes(16).toString('hex'), queued: [], bytes: 0, proving: false,
    };
    this.#awaitingProof.set(ws, pending);
    // eslint-disable-next-line no-param-reassign
    ws.onmessage = (evt) => this.#takeBeforeProof(ws, pending, evt);
    // eslint-disable-next-line no-param-reassign
    ws.onclose = () => { this.#awaitingProof.delete(ws); };
    // eslint-disable-next-line no-param-reassign
    ws.onerror = () => {};
    try {
      ws.send(JSON.stringify({ type: EPHEMERAL_FRAME.CHALLENGE, challenge: pending.challenge }));
    } catch (error) {
      this.#awaitingProof.delete(ws);
      log.warn(`Temporary connection from ${ip}:${port} could not be sent its challenge: ${error.message}`);
    }
  }

  /**
   * A frame on a temporary connection whose opener has not yet proven itself: the
   * proof is judged, anything else waits for it.
   * @param {WebSocket} ws
   * @param {object} pending
   * @param {{data: string|Buffer}} evt
   * @private
   */
  #takeBeforeProof(ws, pending, evt) {
    const bytes = Buffer.isBuffer(evt.data) ? evt.data.length : Buffer.byteLength(String(evt.data), 'utf8');
    if (!pending.proving && !Buffer.isBuffer(evt.data) && bytes <= PROOF_QUEUE_MAX_BYTES) {
      let msg = null;
      try { msg = JSON.parse(evt.data); } catch (_e) { msg = null; }
      if (msg?.type === EPHEMERAL_FRAME.PROOF) {
        // eslint-disable-next-line no-param-reassign
        pending.proving = true;
        this.#judgeProof(ws, pending, msg.proof).catch((error) => log.error(error));
        return;
      }
    }
    if (pending.queued.length >= PROOF_QUEUE_MAX_FRAMES || pending.bytes + bytes > PROOF_QUEUE_MAX_BYTES) {
      this.#awaitingProof.delete(ws);
      try { ws.close(CLOSE_CODES.INVALID_MSG_INBOUND, 'too much arrived before its proof'); } catch (_e) { /* noop */ }
      return;
    }
    pending.queued.push(evt);
    // eslint-disable-next-line no-param-reassign
    pending.bytes += bytes;
  }

  /**
   * Hold the connection if its proof is over its challenge and signed by a listed
   * node, then take what it sent meanwhile; close it otherwise.
   * @param {WebSocket} ws
   * @param {object} pending
   * @param {object} proof
   * @returns {Promise<void>}
   * @private
   */
  async #judgeProof(ws, pending, proof) {
    let proven = false;
    try {
      proven = proof?.purpose === EPHEMERAL_PROOF_PURPOSE && proof.challenge === pending.challenge
        && typeof this.ephemeralProofVerifier === 'function' && await this.ephemeralProofVerifier(proof) === true;
    } catch (error) {
      log.warn(`Temporary connection from ${pending.ip}:${pending.port}: its proof could not be checked: ${error.message}`);
    }
    if (this.#awaitingProof.get(ws) !== pending) return;
    this.#awaitingProof.delete(ws);
    if (!proven) {
      fluxEventBus.count('peers:ephemeralProof', 'unproven');
      try { ws.close(CLOSE_CODES.EPHEMERAL_UNPROVEN, 'unproven'); } catch (_e) { /* noop */ }
      return;
    }
    fluxEventBus.count('peers:ephemeralProof', 'proven');
    const byCollateral = proof.version === 2 && !proof.pubKey;
    const signer = byCollateral ? `collateral:${proof.from}` : `key:${proof.pubKey}`;
    const peer = this.#admitEphemeral(ws, pending, signer, byCollateral ? signer : `${signer}|${pending.ip}`);
    try { ws.send(JSON.stringify({ type: EPHEMERAL_FRAME.ACCEPTED })); } catch (_e) { /* noop */ }
    pending.queued.forEach((evt) => peer.ws.onmessage?.(evt));
  }

  /**
   * Hold a temporary connection whose opener proved itself.
   *
   * It is held apart from the peer set, as the asking node holds its end: it
   * joins no count, takes no part in a crossing or duplicate decision, and is
   * sent no peer exchange, so a peer connection to the same node opening beside
   * it leaves it, and its question, standing. One is held per slot and per
   * address, the newer replacing the older; a signer holds at most
   * EPHEMERAL_PER_SIGNER, and all signers together at most
   * fluxapps.hashSyncEphemeralInboundMax, the oldest closed to make room.
   * @param {WebSocket} ws
   * @param {object} pending
   * @param {string} signer Who proved it: a collateral, or a key.
   * @param {string} slot The collateral, or the key and the address it opened from.
   * @returns {FluxPeerSocket}
   * @private
   */
  #admitEphemeral(ws, pending, signer, slot) {
    const { ip, port, metadata } = pending;
    const key = `${ip}:${port}`;
    const max = config.fluxapps.hashSyncEphemeralInboundMax;
    const held = () => [...this.#ephemeralInbound];
    held().filter(([peer, at]) => at.slot === slot || peer.key === key)
      .forEach(([peer]) => this.#closeEphemeralInbound(peer, CLOSE_CODES.DUPLICATE_PEER, 'replaced'));
    const ofSigner = held().filter(([, at]) => at.signer === signer);
    if (ofSigner.length >= EPHEMERAL_PER_SIGNER) {
      this.#closeEphemeralInbound(ofSigner[0][0], CLOSE_CODES.MAX_CONNECTIONS, `Max number of temporary connections from one signer ${EPHEMERAL_PER_SIGNER} reached`);
    }
    while (this.#ephemeralInbound.size >= max) {
      this.#closeEphemeralInbound(this.#ephemeralInbound.keys().next().value, CLOSE_CODES.MAX_CONNECTIONS, `Max number of temporary connections ${max} reached`);
    }
    const peer = new FluxPeerSocket(ws, ip, port, this);
    peer.source = PEER_SOURCE.INBOUND;
    peer.ephemeral = true;
    if (Array.isArray(metadata.remoteCapabilities) && metadata.remoteCapabilities.length) {
      peer.remoteCapabilities = new Set(metadata.remoteCapabilities);
    }
    if (typeof metadata.remoteClockOffsetMs === 'number' && !Number.isNaN(metadata.remoteClockOffsetMs)) {
      peer.remoteClockOffsetMs = metadata.remoteClockOffsetMs;
    }
    if (typeof metadata.remoteVersion === 'string' && metadata.remoteVersion) {
      peer.remoteVersion = metadata.remoteVersion;
    }
    this.#ephemeralInbound.set(peer, { signer, slot });
    log.info(`Ephemeral connection from ${key} established`);
    return peer;
  }

  /**
   * The temporary connections other nodes hold open to this one.
   * @returns {number}
   */
  get ephemeralInboundCount() {
    return this.#ephemeralInbound.size;
  }

  /** The temporary connections other nodes hold open to this one. */
  * ephemeralInboundValues() {
    yield* this.#ephemeralInbound.keys();
  }

  /**
   * The temporary connections whose opener has not yet proven itself.
   * @returns {number}
   */
  get ephemeralAwaitingProofCount() {
    return this.#awaitingProof.size;
  }

  /**
   * Close a temporary connection another node opened, and stop holding it.
   * @param {FluxPeerSocket} peer
   * @param {number} code
   * @param {string} reason
   * @private
   */
  #closeEphemeralInbound(peer, code, reason) {
    this.#ephemeralInbound.delete(peer);
    peer.detachHandlers();
    try { peer.ws.close(code, reason); } catch (_e) { /* noop */ }
  }

  /**
   * Stop holding a temporary connection, either end's. No reconnection, no
   * tracking, no threshold events.
   * @param {FluxPeerSocket} peer
   * @returns {FluxPeerSocket|null} The connection, when it was held.
   */
  removeEphemeral(peer) {
    if (peer.direction === DIRECTION.INBOUND) {
      if (!this.#ephemeralInbound.delete(peer)) return null;
    } else {
      if (this.#ephemeralPeers.get(peer.key) !== peer) return null;
      this.#ephemeralPeers.delete(peer.key);
    }
    log.info(`Ephemeral connection ${peer.key} removed`);
    return peer;
  }

  /**
   * Settle a reconnect dial from a peer this node already holds on the peer's
   * own verdict on that dial.
   *
   * Called when an inbound duplicate arrives with the X-Flux-Reconnect header.
   * The peer dialed holding no connection to this node, and when its dial opens
   * it keeps it or closes it; a node keeping a connection sends a peer exchange
   * on it at once (add). Settled by the first of:
   * - a message on the new socket: the peer kept it, so it replaces the
   *   existing connection, which the peer does not hold;
   * - the new socket closing: the peer did not keep it, as when it holds the
   *   existing connection and the two are a crossing (resolveCrossing), and the
   *   existing one stays;
   * - the existing connection ending: the dial is closed with it, as what it
   *   contested is gone, and the peer dials again.
   * No clock decides it: a slow link or a stalled peer delays the verdict and
   * cannot change it. One dial per peer awaits its verdict: a newer reconnect
   * dial from the same peer closes the one before it.
   *
   * @param {FluxPeerSocket} existing - The current peer connection
   * @param {WebSocket} ws - The new inbound WebSocket
   * @param {string} ip
   * @param {string} port
   * @param {object} metadata - Peer metadata from upgrade headers
   * @private
   */
  #awaitReconnectVerdict(existing, ws, ip, port, metadata) {
    const { key } = existing;
    this.#awaitingVerdict.get(key)?.(CLOSE_CODES.DUPLICATE_PEER, 'Superseded by a newer reconnect');

    let abandon;
    let rejected;
    const settle = () => {
      ws.removeListener('close', rejected);
      ws.onmessage = null;
      if (this.#awaitingVerdict.get(key) === abandon) this.#awaitingVerdict.delete(key);
    };

    abandon = (code, reason) => {
      settle();
      try { ws.close(code, reason); } catch (_e) { /* noop */ }
    };

    rejected = () => {
      settle();
      if (this.get(existing.key) === existing && existing.isAlive
        && existing.direction === DIRECTION.OUTBOUND) {
        this.#reportCrossing(existing, DIRECTION.OUTBOUND);
      }
      log.info(`Reconnect from ${existing.key}: the peer closed its new connection and kept the existing one`);
    };

    const kept = (evt) => {
      settle();
      log.info(`Reconnect from ${existing.key}: the peer kept its new connection, replacing the existing one`);
      const peer = this.add(ws, ip, port, { source: PEER_SOURCE.INBOUND, ...metadata });
      peer.ws.onmessage(evt);
    };

    this.#awaitingVerdict.set(key, abandon);
    ws.onmessage = kept;
    ws.once('close', rejected);
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    return this.#peers.has(key);
  }

  /**
   * @param {string} key
   * @returns {FluxPeerSocket|undefined}
   */
  get(key) {
    return this.#peers.get(key);
  }

  // --- Iteration ---

  * outboundValues() {
    for (const key of this.#outboundKeys) {
      const peer = this.#peers.get(key);
      if (peer) yield peer;
    }
  }

  /** The connections whose link handshake has not settled. */
  * handshakingValues() {
    yield* this.#handshaking.values();
  }

  * inboundValues() {
    for (const key of this.#inboundKeys) {
      const peer = this.#peers.get(key);
      if (peer) yield peer;
    }
  }

  * allValues() {
    yield* this.#peers.values();
  }

  // --- Counts ---

  // Level accessor for the latched peerThresholdReached edge: a subscriber that
  // attaches after the threshold was crossed never sees the event, so it must
  // be able to read the current state.
  //
  // A BOOLEAN, because that is the question every caller asks. A count that
  // reported the size above the threshold and 0 below it would mean "no peers"
  // and "eleven peers" with the same value, and a reader could not tell which.
  // Anything wanting the number calls getNumberOfPeers.
  isAboveThreshold() {
    return this.#aboveThreshold;
  }

  get outboundCount() {
    return this.#outboundKeys.size;
  }

  get inboundCount() {
    return this.#inboundKeys.size;
  }

  getNumberOfPeers() {
    return this.#peers.size;
  }

  /**
   * This node's own socket address, so it can be told apart from a peer.
   *
   * Set rather than derived here: this class is deliberately free of the
   * network helpers, and the address is known by the time peering starts.
   */
  setOwnSocketAddress(socketAddress) {
    this.#ownSocketAddress = socketAddress;
  }

  /**
   * This node's own socket address, as last learned.
   *
   * Answered from here rather than fetched, because this is where the fact
   * already lives: fluxNetworkHelper pushes every refresh in through
   * setOwnSocketAddress, from the one place the node learns what it is. The
   * alternative - asking benchmark - is an RPC with no cache behind it, and the
   * dial path needs this on every attempt.
   *
   * @returns {string|null} ip:port, or null while the node has not been told
   */
  getOwnSocketAddress() {
    return this.#ownSocketAddress;
  }

  /**
   * Which of a crossing pair's two connections this node keeps: the one dialed
   * by the lower of the two socket addresses. Both ends compute it from the same
   * two addresses, so they agree whatever order the connections established in
   * at either end. Null while this node does not know its own address, or when
   * the two cannot be ordered; the connection already held then stays.
   * @param {string} peerKey The peer's ip:port.
   * @returns {string|null} DIRECTION.OUTBOUND, DIRECTION.INBOUND or null.
   */
  crossingSurvivor(peerKey) {
    const order = compareSocketAddresses(this.#ownSocketAddress, peerKey);
    if (!order) return null;
    return order < 0 ? DIRECTION.OUTBOUND : DIRECTION.INBOUND;
  }

  /**
   * Whether a connection just established to a peer this node already holds
   * replaces the held one. A held connection that is no longer alive is always
   * replaced. A live one is never replaced by another in the same direction.
   * Two live connections in opposite directions are a crossing, and the
   * survivor is crossingSurvivor's.
   * @param {object} existing The held peer.
   * @param {string} direction The newcomer's DIRECTION.
   * @returns {boolean}
   */
  newcomerReplaces(existing, direction) {
    if (!existing.isAlive) return true;
    if (existing.direction === direction) return false;
    return this.crossingSurvivor(existing.key) === direction;
  }

  /**
   * newcomerReplaces, for a connection just established to a peer this node
   * already holds, reporting the crossing when the two are live and opposite.
   * The one exception is an inbound reconnect dial the held outbound would
   * outlive: the held one may be dead, so the peer's verdict on its dial
   * reports it.
   * @param {object} existing The held peer.
   * @param {string} direction The newcomer's DIRECTION.
   * @returns {boolean} Whether the newcomer replaces the held peer.
   */
  resolveCrossing(existing, direction) {
    const replaces = this.newcomerReplaces(existing, direction);
    if (existing.isAlive && existing.direction !== direction) {
      this.#reportCrossing(existing, replaces ? direction : existing.direction);
    }
    return replaces;
  }

  /**
   * Log and count a crossing with the held peer, and which of its two
   * connections the pair keeps.
   * @param {object} existing The held peer.
   * @param {string} kept The DIRECTION of the connection kept.
   * @private
   */
  #reportCrossing(existing, kept) {
    const why = this.crossingSurvivor(existing.key)
      ? 'dialed by the lower address'
      : 'held, as this node does not know its own address';
    log.info(`Crossing connections with ${existing.key}: keeping the ${kept} one, ${why}`);
    fluxEventBus.count('peers:crossing', kept);
  }

  getPeerFluxUptime(key) {
    const peer = this.#peers.get(key);
    if (!peer || peer.remoteFluxUptime === null) return null;
    return peer.remoteFluxUptime + (Date.now() - peer.connectedAt) / 1000;
  }

  /**
   * Peers worth asking for app state.
   *
   * A peer that can refuse is asked whatever its uptime, because it answers the
   * question the uptime was standing in for. The bar was 7500 seconds and the
   * block fallback is 125 minutes, which is the same 7500 seconds, so it only
   * ever admitted peers that had already become authoritative by the slow road
   * - and it was self-reported, read from a header the peer sets on its own
   * upgrade response, so it excluded honest young nodes and no dishonest one.
   *
   * A peer that CANNOT refuse still has the bar, and this is the whole reason
   * the capability exists rather than the bar simply being deleted. An older
   * build answers a request it cannot serve with an empty batch, which is
   * indistinguishable from a complete survey of an empty network - so dropping
   * the bar for those would put the original defect back during exactly the
   * window that makes it likely, a rolling upgrade with many young nodes.
   *
   * The branch retires with the last build that cannot refuse, and the bar and
   * getPeerFluxUptime go with it.
   * @param {number} [count] Cap on how many to return.
   * @returns {Array} peers, shuffled.
   */
  getEligibleSyncPeers(count) {
    const eligible = [];
    const ownKey = this.#ownSocketAddress;
    for (const peer of this.#peers.values()) {
      // Never ourselves. A node that syncs from itself learns nothing it does
      // not already hold, and this asks for a fixed small number of peers - so
      // drawing self spends one of very few attempts on a guaranteed
      // non-answer, and on a small fleet that is the difference between the
      // spawner starting and never starting at all. Observed doing exactly
      // that: a node asked its own address, timed out at zero completions, and
      // never published SPAWNER_READY.
      if (ownKey && peer.key === ownKey) continue;
      if (peer.missedPongs !== 0) continue;
      if (!peer.remoteCapabilities.has('appStateSync')) continue;
      if (!peer.remoteCapabilities.has('appStateSyncRefusal')) {
        const uptime = this.getPeerFluxUptime(peer.key);
        if (uptime === null || uptime < LEGACY_MIN_PEER_UPTIME_SECONDS) continue;
      }
      eligible.push(peer);
    }
    for (let i = eligible.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [eligible[i], eligible[j]] = [eligible[j], eligible[i]];
    }
    return count ? eligible.slice(0, count) : eligible;
  }

  /**
   * The peers that speak the policy bundle protocol.
   *
   * A peer without the capability is not silent, it is not listening: it has no handler
   * for fluxpolicyrequest, so an ask to it can only end on its deadline, and an adoption
   * announcement reaches it as an unrecognised type. Both are answered by not asking.
   *
   * THE EMPTY ANSWER IS MEANINGFUL AND IS NOT "the network holds nothing". It is this node
   * having nobody to ask, which during a rollout is the ordinary state of the first node
   * to upgrade - see policyStore.considerBackstopFetch, which treats the two differently.
   * @returns {Array} peers.
   */
  getPolicyCapablePeers() {
    const capable = [];
    const ownKey = this.#ownSocketAddress;
    for (const peer of this.#peers.values()) {
      if (ownKey && peer.key === ownKey) continue;
      if (!peer.remoteCapabilities.has('policyBundle')) continue;
      capable.push(peer);
    }
    return capable;
  }

  /**
   * The peers whose link has authenticated as Arcane (services/arcaneLink.js).
   * @returns {FluxPeerSocket[]}
   */
  getAuthenticatedPeers() {
    const authenticated = [];
    for (const peer of this.#peers.values()) {
      if (peer.link?.authenticated) authenticated.push(peer);
    }
    return authenticated;
  }

  /**
   * The peers whose link has not authenticated.
   * @returns {FluxPeerSocket[]}
   */
  getUnauthenticatedPeers() {
    const unauthenticated = [];
    for (const peer of this.#peers.values()) {
      if (!peer.link?.authenticated) unauthenticated.push(peer);
    }
    return unauthenticated;
  }

  /**
   * An authenticated link stopped being one: its connection closed, or its peer
   * gave up on it. Listeners learn it through `authenticatedLinkLost`.
   * @param {string} key
   */
  noteAuthenticatedLinkLost(key) {
    this.emit('authenticatedLinkLost', key);
  }

  /**
   * A joined connection's link authenticated. Listeners learn it through
   * `authenticatedLinkGained`.
   * @param {string} key
   */
  noteAuthenticatedLinkGained(key) {
    this.emit('authenticatedLinkGained', key);
  }

  /**
   * How many distinct IPs this node holds an authenticated link to.
   * @returns {number}
   */
  authenticatedIpCount() {
    return new Set(this.getAuthenticatedPeers().map((peer) => peer.ip)).size;
  }

  /**
   * Whether a sync response arriving on this connection is still wanted.
   *
   * Asked with the socket rather than the address because the two are not the
   * same thing: a peer that reconnects keeps its `ip:port` while becoming a
   * different connection, and nothing arriving on the new one is an answer to
   * a request written into the old one.
   *
   * Closed by default. An unsolicited sync response is dropped, which is what
   * happens before anything registers an answer here.
   * @param {FluxPeerSocket} peerSocket
   * @returns {boolean}
   */
  isSyncResponseWanted(peerSocket) {
    if (!this.syncResponseWanted) return false;
    return this.syncResponseWanted(peerSocket);
  }

  /**
   * Whether a sync response arriving now is taken. Narrower than isSyncResponseWanted,
   * which also holds while work already received is finished.
   * @param {object} peerSocket
   * @returns {boolean}
   */
  isSyncArrivalWanted(peerSocket) {
    if (!this.syncArrivalWanted) return false;
    return this.syncArrivalWanted(peerSocket);
  }

  // --- Liveness ---

  /**
   * Ping every connected peer and every temporary connection another node holds
   * open to this one: one that stops answering is closed, as a peer is.
   */
  pingAll() {
    for (const peer of this.#peers.values()) {
      peer.ping();
    }
    for (const peer of this.#ephemeralInbound.keys()) {
      peer.ping();
    }
  }

  // --- Reconnection queue ---

  /**
   * Queue an outbound peer for reconnection by fluxDiscovery.
   * @param {string} ip
   * @param {string} port
   */
  queueReconnect(ip, port) {
    const key = `${ip}:${port}`;
    const existing = this.#reconnectQueue.get(key);
    if (existing) {
      existing.attempts += 1;
      existing.lastAttempt = Date.now();
    } else {
      this.#reconnectQueue.set(key, {
        ip, port, attempts: 1, lastAttempt: Date.now(),
      });
    }
  }

  getReconnectQueue() {
    return this.#reconnectQueue;
  }

  clearReconnectEntry(key) {
    this.#reconnectQueue.delete(key);
  }

  // --- Unstable node tracking ---

  /**
   * Track a disconnect for unstable node detection.
   * @param {string} ip
   * @param {string} port
   */
  trackDisconnect(ip, port) {
    const key = `${ip}:${port}`;
    const now = Date.now();
    const entry = this.#unstableNodes.get(key);
    if (entry) {
      if (now - entry.firstDisconnect > UNSTABLE_WINDOW_MS) {
        // Window expired, reset
        this.#unstableNodes.set(key, { disconnects: 1, firstDisconnect: now });
      } else {
        entry.disconnects += 1;
      }
    } else {
      this.#unstableNodes.set(key, { disconnects: 1, firstDisconnect: now });
    }
  }

  /**
   * Check if a node is considered unstable.
   * @param {string} ip
   * @param {string} port
   * @returns {boolean}
   */
  isUnstable(ip, port) {
    const key = `${ip}:${port}`;
    const entry = this.#unstableNodes.get(key);
    if (!entry) return false;
    if (Date.now() - entry.firstDisconnect > UNSTABLE_WINDOW_MS) {
      this.#unstableNodes.delete(key);
      return false;
    }
    return entry.disconnects >= UNSTABLE_DISCONNECT_THRESHOLD;
  }

  /**
   * Remove expired entries from the unstable nodes map.
   */
  pruneUnstableList() {
    const now = Date.now();
    for (const [key, entry] of this.#unstableNodes) {
      if (now - entry.firstDisconnect > UNSTABLE_WINDOW_MS) {
        this.#unstableNodes.delete(key);
      }
    }
  }

  // --- Close code classification ---

  /**
   * How many inbound connections a node takes: it grows with the network, within
   * four and nine times the inbound minimum, and never falls below the network's floor.
   * @param {number} numberOfFluxNodes
   * @returns {number}
   */
  static incomingCap(numberOfFluxNodes) {
    const { minIncoming, incomingCapFloor } = config.fluxapps;
    return Math.max(4 * minIncoming, Math.min(numberOfFluxNodes / 160, 9 * minIncoming), incomingCapFloor);
  }

  /**
   * Should we queue this peer for reconnection?
   * Whitelist approach: only reconnect for codes that mean "peer went away unexpectedly".
   * Everything else (policy, auth, admin close, duplicate) means "don't retry".
   * @param {number} [closeCode]
   * @returns {boolean}
   */
  static shouldReconnect(closeCode) {
    // No close code = unexpected disconnect (network failure, crash)
    if (!closeCode) return true;
    // Standard WebSocket codes (1000-1015): normal close, going away, abnormal — worth retrying
    if (closeCode <= 1015) return true;
    // Dead connection: peer stopped responding, worth retrying
    if (closeCode === CLOSE_CODES.DEAD_CONNECTION) return true;
    // Max connections: remote is full, try again next cycle
    if (closeCode === CLOSE_CODES.MAX_CONNECTIONS) return true;
    // Node unconfirmed: the remote is still booting and has not opened its
    // application gate yet - a statement about when, not about us. It is the
    // one refusal that is certain to stop applying, and on the fleet the same
    // node dialled back 150ms later. A build that refuses the upgrade never
    // gets this far, but the network is mixed and older nodes still close with
    // it after the handshake.
    if (closeCode === CLOSE_CODES.NODE_UNCONFIRMED) return true;
    // Everything else: policy violation, auth failure, admin close, duplicate — don't retry
    return false;
  }

  // --- Network state ---

  /**
   * @returns {boolean} true if no peers connected
   */
  allPeersDown() {
    return this.#peers.size === 0;
  }

  // --- Utility ---

  /**
   * Get a random peer from a given direction.
   * @param {'inbound'|'outbound'} direction
   * @returns {FluxPeerSocket|null}
   */
  getRandomPeer(direction) {
    const keys = direction === DIRECTION.INBOUND ? this.#inboundKeys : this.#outboundKeys;
    if (keys.size === 0) return null;
    const arr = [...keys];
    const randomKey = arr[Math.floor(Math.random() * arr.length)];
    return this.#peers.get(randomKey) || null;
  }

  /**
   * Find peers by IP, optionally filtered by direction.
   * @param {string} ip
   * @param {'inbound'|'outbound'} [direction]
   * @returns {FluxPeerSocket[]}
   */
  findByIp(ip, direction) {
    const results = [];
    const iter = direction
      ? (direction === DIRECTION.INBOUND ? this.inboundValues() : this.outboundValues())
      : this.allValues();
    for (const peer of iter) {
      if (peer.ip === ip) results.push(peer);
    }
    return results;
  }

  // --- Pending connections ---

  /**
   * Mark an outbound connection as in progress (prevents race conditions).
   * @param {string} key - ip:port
   */
  markPending(key) { this.#pendingConnections.add(key); }

  /**
   * Clear a pending connection marker.
   * @param {string} key - ip:port
   */
  clearPending(key) { this.#pendingConnections.delete(key); }

  /**
   * Check if an outbound connection is currently being established.
   * @param {string} key - ip:port
   * @returns {boolean}
   */
  isPending(key) { return this.#pendingConnections.has(key) || this.#handshaking.has(key); }

  // --- Broadcast ---

  /**
   * Send data to every connected peer, or to the peers of one direction, skipping one.
   * The peers are taken once, both directions together: a peer that links while the
   * sends are under way is not among them, and learns what was sent from the state
   * sync its link starts, which serves what this node recorded before sending.
   * @param {string|Buffer} data
   * @param {object} [options]
   * @param {string} [options.direction] - DIRECTION.INBOUND or DIRECTION.OUTBOUND
   * @param {string} [options.exclude] - peer key to skip
   * @param {number} [options.delayMs=25] - delay between sends
   */
  async broadcast(data, options = {}) {
    const { direction, exclude, delayMs = 25 } = options;
    // The keys are taken once, and each is looked up again at the moment it is
    // sent to. This loop awaits between sends, so the peer map is free to change
    // under it - a peer dropped by the monitor, a peer this loop evicts itself -
    // and a live iterator would make the result depend on when that happened.
    // Looking the key up again keeps the one behaviour that matters: a peer that
    // has gone while we were delaying is skipped rather than sent to.
    const outbound = direction === DIRECTION.INBOUND ? [] : [...this.#outboundKeys];
    const inbound = direction === DIRECTION.OUTBOUND ? [] : [...this.#inboundKeys];
    for (const key of [...outbound, ...inbound]) {
      if (exclude && key === exclude) continue;
      const peer = this.#peers.get(key);
      if (!peer) continue;
      try {
        await serviceHelper.delay(delayMs);
        if (!peer.send(data)) {
          throw new Error(`Connection to ${peer.key} is not open`);
        }
      } catch (e) {
        try {
          const code = peer.direction === DIRECTION.OUTBOUND ? CLOSE_CODES.CLOSED_OUTBOUND : CLOSE_CODES.CLOSED_INBOUND;
          // Evicted, not closed. send() returns false only when the socket is
          // already not open, so this path is reached exactly when close() can
          // achieve nothing: no frame goes out, onclose has been and gone or
          // will never come, and ping() skips a non-open socket so the missed
          // pong that would eventually terminate it is never counted. The peer
          // would sit in the map holding a place no reconnect is dialled for
          // and offering itself as a sync source, until ws times the close out.
          this.evict(peer.key, code, 'send failure');
        } catch (err) {
          log.error(err);
        }
      }
    }
  }

  // --- IP group tracking ---

  /**
   * Groups IPs by their /16 prefix (first two octets).
   * Heuristic for "same hosting provider" — not a real CIDR calculation,
   * but sufficient for peer diversity across datacenters.
   * @param {string} ip
   * @returns {string}
   */
  static getIpGroup(ip) {
    const parts = ip.split('.');
    return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : ip;
  }

  /**
   * Check if a given IP group already has a connected peer in a direction.
   * @param {string} ipGroup - /16 prefix e.g. "192.168"
   * @param {'inbound'|'outbound'} direction
   * @returns {boolean}
   */
  isIpGroupConnected(ipGroup, direction) {
    return (this.#ipGroupCounts.get(`${direction}:${ipGroup}`) || 0) > 0;
  }

  /**
   * Get the number of unique IPs connected in a direction.
   * @param {'inbound'|'outbound'} direction
   * @returns {number}
   */
  getUniqueIpCount(direction) {
    let count = 0;
    for (const [key] of this.#uniqueIps) {
      if (key.startsWith(`${direction}:`)) count += 1;
    }
    return count;
  }

  /**
   * Get the set of connected IP groups for a direction.
   * @param {'inbound'|'outbound'} direction
   * @returns {Set<string>}
   */
  getConnectedIpGroups(direction) {
    const groups = new Set();
    const prefix = `${direction}:`;
    for (const [key] of this.#ipGroupCounts) {
      if (key.startsWith(prefix)) {
        groups.add(key.substring(prefix.length));
      }
    }
    return groups;
  }

  /**
   * Check if more peers are needed in a given direction.
   * @param {'inbound'|'outbound'} direction
   * @param {object} [thresholds]
   * @param {number} [thresholds.maxCount] - max peer count
   * @param {number} [thresholds.minUniqueIps] - min unique IPs
   * @returns {boolean}
   */
  needsMorePeers(direction, thresholds = {}) {
    const defaults = direction === DIRECTION.OUTBOUND
      ? { maxCount: 14, minUniqueIps: 9 }
      : { maxCount: 12, minUniqueIps: 5 };
    const { maxCount = defaults.maxCount, minUniqueIps = defaults.minUniqueIps } = thresholds;
    const count = direction === DIRECTION.OUTBOUND ? this.outboundCount : this.inboundCount;
    const uniqueIps = this.getUniqueIpCount(direction);
    return count < maxCount || uniqueIps < minUniqueIps;
  }

  /**
   * Check if a peer can be accepted for connection.
   * @param {string} ip
   * @param {string} port
   * @param {'inbound'|'outbound'} direction
   * @param {string} myIpGroup - our own IP group
   * @returns {boolean}
   */
  canAcceptPeer(ip, port, direction, myIpGroup) {
    const key = `${ip}:${port}`;
    if (this.has(key)) return false;
    const peerIpGroup = FluxPeerManager.getIpGroup(ip);
    if (peerIpGroup === myIpGroup) return false;
    if (this.isIpGroupConnected(peerIpGroup, direction)) return false;
    return true;
  }

  // --- Inbound connection validation ---

  /**
   * Validate and add an inbound WebSocket connection.
   * Handles max connections, IPv4 extraction, private IP rejection, and duplicate checks.
   * Extracts remote peer metadata (capabilities, clock offset) from the HTTP upgrade request headers.
   *
   * Called by socketServer route matching. For `/ws/flux/:port`, args are (ws, port, request).
   * For `/ws/flux`, args are (ws, request) — the request lands in optionalPort.
   *
   * @param {WebSocket} ws
   * @param {string|object} [optionalPort] - Port string, or the request object if no :port in route
   * @param {object} [request] - HTTP upgrade request (carries headers for metadata extraction)
   */
  validateAndAddInbound(ws, optionalPort, request) {
    if (!this.acceptingConnections) {
      ws.close(CLOSE_CODES.NODE_UNCONFIRMED, 'node not confirmed');
      return;
    }
    // The path port is the caller's to choose, and a connection is one per
    // ip:port: held to the ports a node can serve on, one address holds at most
    // as many connections as there are of them.
    if (typeof optionalPort === 'string'
      && (!allowedPortsSet.has(Number(optionalPort)) || String(Number(optionalPort)) !== optionalPort)) {
      ws.close(CLOSE_CODES.PORT_NOT_ALLOWED, 'port not allowed');
      return;
    }
    try {
      let port;
      let req;
      if (typeof optionalPort === 'object' && optionalPort !== null) {
        // No :port in route — optionalPort is actually the request
        req = optionalPort;
        port = String(DEFAULT_API_PORT);
      } else {
        port = optionalPort || String(DEFAULT_API_PORT);
        req = request;
      }

      // Extract remote peer metadata from upgrade request headers
      const metadata = {};
      if (req && req.headers) {
        if (req.headers['x-flux-capabilities']) {
          metadata.remoteCapabilities = req.headers['x-flux-capabilities']
            .split(',').map((s) => s.trim()).filter(Boolean);
        }
        const clockHeader = req.headers['x-flux-clock-offset'];
        if (clockHeader !== undefined) {
          metadata.remoteClockOffsetMs = Number(clockHeader);
        }
        if (req.headers['x-flux-version']) {
          metadata.remoteVersion = req.headers['x-flux-version'];
        }
        if (req.headers['x-flux-uptime']) {
          metadata.remoteFluxUptime = Number(req.headers['x-flux-uptime']);
        }
      }
      const ephemeral = req?.headers?.[EPHEMERAL_HEADER] === '1';
      const maxCon = FluxPeerManager.incomingCap(this.numberOfFluxNodes);
      // An inbound connection still in its link handshake holds a socket and
      // its queued frames as surely as one that has joined.
      if (!ephemeral && this.inboundCount + this.#handshakingInboundCount() > maxCon) {
        setTimeout(() => {
          ws.close(CLOSE_CODES.MAX_CONNECTIONS, `Max number of incomming connections ${maxCon} reached`);
        }, 1000);
        return;
      }

      let ipv4Peer;
      try {
        ipv4Peer = (callerAddress(req) || '').replace('::ffff:', '');
      } catch (error) {
        log.error(error);
        return;
      }
      if (!ipv4Peer) {
        log.error('validateAndAddInbound: could not determine remote IP');
        return;
      }

      if (serviceHelper.isNonRoutableAddress(ipv4Peer)) {
        setTimeout(() => {
          ws.close(CLOSE_CODES.PRIVATE_IP, 'Peer received is using internal IP');
        }, 1000);
        log.error(`Incoming connection of peer from internal IP not allowed: ${ipv4Peer}`);
        return;
      }

      if (ephemeral) {
        this.#awaitProof(ws, ipv4Peer, port, metadata);
        return;
      }

      const key = `${ipv4Peer}:${port}`;
      const existing = this.connectionTo(key);
      if (existing) {
        if (existing && !existing.isAlive) {
          log.info(`Replacing stale inbound connection ${key}`);
          this.add(ws, ipv4Peer, port, { source: PEER_SOURCE.INBOUND, ...metadata });
          return;
        }
        const isReconnect = req && req.headers && req.headers['x-flux-reconnect'];
        // Both ends dialed at once: this inbound is the pair's other connection.
        // A reconnect dial says the held one may be dead, so when the held one
        // would stay, the peer's verdict on its dial decides whether the two crossed.
        if (existing && existing.direction === DIRECTION.OUTBOUND) {
          const heldMayBeDead = isReconnect && !this.newcomerReplaces(existing, DIRECTION.INBOUND);
          if (!heldMayBeDead && this.resolveCrossing(existing, DIRECTION.INBOUND)) {
            this.add(ws, ipv4Peer, port, { source: PEER_SOURCE.INBOUND, ...metadata });
            return;
          }
        }
        // The remote holds no connection to this node, or did when it dialed:
        // whether its dial replaces the existing one is the remote's to say.
        if (isReconnect && existing) {
          this.#awaitReconnectVerdict(existing, ws, ipv4Peer, port, metadata);
          return;
        }
        setTimeout(() => {
          ws.close(CLOSE_CODES.DUPLICATE_PEER, 'Peer already connected');
        }, 1000);
        return;
      }

      this.add(ws, ipv4Peer, port, { source: PEER_SOURCE.INBOUND, ...metadata });
    } catch (error) {
      log.error(error);
    }
  }

  // --- Reconnect candidates ---

  /**
   * Get filtered reconnect candidates (outbound only).
   * Returns entries that are: not already connected, not unstable, ≤3 attempts.
   * Cleans up ineligible entries internally.
   * @returns {Array<{key: string, ip: string, port: string, attempts: number}>}
   */
  getReconnectCandidates() {
    const candidates = [];
    for (const [key, entry] of this.#reconnectQueue) {
      if (this.has(key)) {
        this.#reconnectQueue.delete(key);
        continue;
      }
      if (this.isUnstable(entry.ip, entry.port)) {
        this.#reconnectQueue.delete(key);
        continue;
      }
      if (entry.attempts > 3) {
        this.#reconnectQueue.delete(key);
        continue;
      }
      candidates.push({ key, ...entry });
    }
    return candidates;
  }

  // --- Failed connection tracking ---

  /**
   * Record a failed connection attempt for backoff tracking.
   * @param {string} ip
   * @param {string} port
   */
  recordFailedConnection(ip, port) {
    const key = `${ip}:${port}`;
    const entry = this.#failedConnections.get(key);
    if (entry) {
      entry.attempts += 1;
      entry.lastAttempt = Date.now();
    } else {
      this.#failedConnections.set(key, { attempts: 1, lastAttempt: Date.now() });
    }
  }

  /**
   * Check if a connection attempt should be made (respects backoff).
   * @param {string} ip
   * @param {string} port
   * @returns {boolean}
   */
  shouldAttemptConnection(ip, port) {
    const key = `${ip}:${port}`;
    if (this.has(key)) return false;
    const entry = this.#failedConnections.get(key);
    if (!entry) return true;
    const backoffIdx = Math.min(entry.attempts - 1, FluxPeerManager.CONNECTION_BACKOFF_MS.length - 1);
    const backoffMs = FluxPeerManager.CONNECTION_BACKOFF_MS[backoffIdx];
    return (Date.now() - entry.lastAttempt) >= backoffMs;
  }

  // --- Diagnostics ---

  getStats() {
    let dead = 0;
    for (const peer of this.#peers.values()) {
      if (!peer.isAlive) dead += 1;
    }
    return {
      inbound: this.#inboundKeys.size,
      outbound: this.#outboundKeys.size,
      total: this.#peers.size,
      dead,
      reconnectQueue: this.#reconnectQueue.size,
      unstable: this.#unstableNodes.size,
      peerTopology: this.#peerTopology.size,
    };
  }

  // --- History ---

  /**
   * Record a peer lifecycle event to the ring buffer.
   * @param {object} data Event data (event, ip, port, direction, etc.)
   * @private
   */
  #recordEvent(data) {
    this.#history[this.#historyIndex] = { timestamp: Date.now(), ...data };
    this.#historyIndex = (this.#historyIndex + 1) % HISTORY_BUFFER_SIZE;
    this.#historyCount += 1;
  }

  /**
   * Get peer history events in chronological order.
   * @returns {Array<object>}
   */
  getHistory() {
    const count = Math.min(this.#historyCount, HISTORY_BUFFER_SIZE);
    if (count === 0) return [];
    if (this.#historyCount <= HISTORY_BUFFER_SIZE) {
      // Buffer hasn't wrapped yet
      return this.#history.slice(0, count);
    }
    // Buffer has wrapped — oldest is at #historyIndex, newest is at #historyIndex - 1
    return [
      ...this.#history.slice(this.#historyIndex),
      ...this.#history.slice(0, this.#historyIndex),
    ];
  }

  /**
   * Get filtered peer history events.
   * @param {object} [filters]
   * @param {string} [filters.ip] IP prefix to match
   * @param {number} [filters.code] Close code to match
   * @param {string} [filters.event] Event type to match
   * @param {number} [filters.since] Only events after this timestamp
   * @param {number} [filters.limit] Max number of most recent events
   * @returns {Array<object>}
   */
  getFilteredHistory(filters = {}) {
    let events = this.getHistory();
    const { ip, code, event, since, limit } = filters;
    if (since) events = events.filter((e) => e.timestamp >= since);
    if (ip) events = events.filter((e) => e.ip.startsWith(ip));
    if (code) events = events.filter((e) => e.closeCode === code);
    if (event) events = events.filter((e) => e.event === event);
    if (limit && limit > 0) events = events.slice(-limit);
    return events;
  }

  // --- Binary message dispatch ---

  /**
   * Handle an incoming binary WebSocket frame.
   * @param {FluxPeerSocket} peer
   * @param {Buffer} buf
   */
  handleBinaryMessage(peer, buf) {
    if (buf.length < 1) return;
    try {
      const type = buf[0];
      switch (type) {
        case peerCodec.MSG_TYPE.HASH_PRESENT: {
          if (buf.length < 21) return;
          const { hash } = peerCodec.decodeHashPresent(buf);
          if (this.hashHandlers) this.hashHandlers.handleHashPresent(peer, hash);
          break;
        }
        case peerCodec.MSG_TYPE.HASH_REQUEST: {
          if (buf.length < 21) return;
          const { hash } = peerCodec.decodeHashRequest(buf);
          if (this.hashHandlers) this.hashHandlers.handleHashRequest(peer, hash);
          break;
        }
        case peerCodec.MSG_TYPE.NAK: {
          if (buf.length < 22) return;
          const nak = peerCodec.decodeNak(buf);
          peer.onNakReceived(nak.hash, nak.reason);
          break;
        }
        // A temporary connection is no peer, so it has no peers to report.
        case peerCodec.MSG_TYPE.PEER_EXCHANGE: {
          if (peer.ephemeral || !peer.remoteCapabilities.has('peerExchange')) return;
          if (buf.length < 5) return;
          const { outbound, inbound } = peerCodec.decodePeerExchange(buf);
          this.handlePeerExchange(peer, outbound, inbound);
          break;
        }
        case peerCodec.MSG_TYPE.PEER_UPDATE: {
          if (peer.ephemeral || !peer.remoteCapabilities.has('peerExchange')) return;
          if (buf.length < 7) return;
          const { addOutbound, addInbound, rm } = peerCodec.decodePeerUpdate(buf);
          this.handlePeerUpdate(peer, addOutbound, addInbound, rm);
          break;
        }
        case peerCodec.MSG_TYPE.REQUEST_TEMP_MESSAGES: {
          const decoded = peerCodec.decodeSignedSyncRequest(buf);
          if (!decoded) break;
          if (this.hashHandlers?.handleTempMessagesRequest) {
            this.hashHandlers.handleTempMessagesRequest(peer, decoded);
          }
          break;
        }
        case peerCodec.MSG_TYPE.REQUEST_APP_RUNNING: {
          const decoded = peerCodec.decodeSignedSyncRequest(buf);
          if (!decoded) break;
          if (this.hashHandlers?.handleAppRunningRequest) {
            this.hashHandlers.handleAppRunningRequest(peer, decoded);
          }
          break;
        }
        case peerCodec.MSG_TYPE.REQUEST_APP_INSTALLING: {
          const decoded = peerCodec.decodeSignedSyncRequest(buf);
          if (!decoded) break;
          if (this.hashHandlers?.handleAppInstallingRequest) {
            this.hashHandlers.handleAppInstallingRequest(peer, decoded);
          }
          break;
        }
        case peerCodec.MSG_TYPE.REQUEST_APP_INSTALLING_ERRORS: {
          const decoded = peerCodec.decodeSignedSyncRequest(buf);
          if (!decoded) break;
          if (this.hashHandlers?.handleAppInstallingErrorsRequest) {
            this.hashHandlers.handleAppInstallingErrorsRequest(peer, decoded);
          }
          break;
        }
        default:
          // Unknown type — ignore for forward compatibility
          break;
      }
    } catch (e) {
      log.error(`Binary message decode error from ${peer.key}: ${e.message}`);
    }
  }

  // --- Peer exchange ---

  /**
   * Send our full peer list to a newly connected peer.
   * @param {FluxPeerSocket} peer
   */
  sendPeerExchange(peer) {
    if (!peer.remoteCapabilities.has('peerExchange')) return;
    const outbound = [];
    const inbound = [];
    for (const p of this.#peers.values()) {
      if (p.key === peer.key) continue;
      if (p.direction === DIRECTION.OUTBOUND) outbound.push(p.key);
      else inbound.push(p.key);
    }
    if (peer.remoteCapabilities.has('binaryMessages')) {
      peer.send(peerCodec.encodePeerExchange(outbound, inbound));
    } else {
      peer.send(JSON.stringify({ type: 'peerExchange', outbound, inbound }));
    }
  }

  /**
   * Schedule a debounced peerUpdate broadcast to all capable peers.
   * @private
   */
  #schedulePeerUpdate() {
    if (this.#peerUpdateTimer) return;
    this.#peerUpdateTimer = setTimeout(() => {
      this.#peerUpdateTimer = null;
      // Net adds and removes — if a key appears in both, they cancel out
      const netAddOut = [...this.#pendingAdds.outbound].filter((k) => !this.#pendingRemoves.has(k));
      const netAddIn = [...this.#pendingAdds.inbound].filter((k) => !this.#pendingRemoves.has(k));
      const allAdds = new Set([...this.#pendingAdds.outbound, ...this.#pendingAdds.inbound]);
      const netRm = [...this.#pendingRemoves].filter((k) => !allAdds.has(k));
      this.#pendingAdds.outbound.clear();
      this.#pendingAdds.inbound.clear();
      this.#pendingRemoves.clear();
      if (netAddOut.length === 0 && netAddIn.length === 0 && netRm.length === 0) return;
      const binBuf = peerCodec.encodePeerUpdate(netAddOut, netAddIn, netRm);
      const jsonStr = JSON.stringify({
        type: 'peerUpdate',
        ...(netAddOut.length ? { addOutbound: netAddOut } : {}),
        ...(netAddIn.length ? { addInbound: netAddIn } : {}),
        ...(netRm.length ? { rm: netRm } : {}),
      });
      for (const peer of this.#peers.values()) {
        if (!peer.remoteCapabilities.has('peerExchange')) continue;
        if (peer.remoteCapabilities.has('binaryMessages')) {
          peer.send(binBuf);
        } else {
          peer.send(jsonStr);
        }
      }
    }, PEER_UPDATE_DEBOUNCE_MS);
  }

  /**
   * Handle incoming full peer exchange from a remote peer.
   * @param {FluxPeerSocket} peer
   * @param {string[]} outbound Remote's outbound peer keys
   * @param {string[]} inbound Remote's inbound peer keys
   */
  handlePeerExchange(peer, outbound, inbound) {
    if (!Array.isArray(outbound) || !Array.isArray(inbound)) return;
    if (this.#peerTopology.size >= PEER_TOPOLOGY_MAX_REPORTERS && !this.#peerTopology.has(peer.key)) return;
    const outSet = new Set();
    const inSet = new Set();
    const outLimit = Math.min(outbound.length, PEER_EXCHANGE_MAX_PEERS);
    for (let i = 0; i < outLimit; i++) {
      if (isValidPeerKey(outbound[i])) outSet.add(outbound[i]);
    }
    const inLimit = Math.min(inbound.length, PEER_EXCHANGE_MAX_PEERS);
    for (let i = 0; i < inLimit; i++) {
      if (isValidPeerKey(inbound[i])) inSet.add(inbound[i]);
    }
    const entry = { outbound: outSet, inbound: inSet };
    this.#peerTopology.set(peer.key, entry);
    this.#notifyListeners({ type: 'exchange', reporter: peer.key, outbound: [...outSet], inbound: [...inSet] });
  }

  /**
   * Handle incoming incremental peer update from a remote peer.
   * @param {FluxPeerSocket} peer
   * @param {string[]} addOutbound Outbound peers added
   * @param {string[]} addInbound Inbound peers added
   * @param {string[]} rm Peers removed
   */
  handlePeerUpdate(peer, addOutbound, addInbound, rm) {
    const existing = this.#peerTopology.get(peer.key);
    if (!existing) return; // ignore without prior full exchange
    const maxPeers = PEER_EXCHANGE_MAX_PEERS * 2;
    if (Array.isArray(addOutbound)) {
      for (const p of addOutbound) {
        if (existing.outbound.size + existing.inbound.size >= maxPeers) break;
        if (isValidPeerKey(p)) existing.outbound.add(p);
      }
    }
    if (Array.isArray(addInbound)) {
      for (const p of addInbound) {
        if (existing.outbound.size + existing.inbound.size >= maxPeers) break;
        if (isValidPeerKey(p)) existing.inbound.add(p);
      }
    }
    if (Array.isArray(rm)) {
      for (const p of rm) {
        existing.outbound.delete(p);
        existing.inbound.delete(p);
      }
    }
    // each is whatever the peer sent: only an array is read as one
    const allAdds = [
      ...(Array.isArray(addOutbound) ? addOutbound : []),
      ...(Array.isArray(addInbound) ? addInbound : []),
    ].filter((p) => typeof p === 'string');
    if (allAdds.length) {
      this.#notifyListeners({ type: 'add', reporter: peer.key, peers: allAdds });
    }
    if (Array.isArray(rm) && rm.length) {
      this.#notifyListeners({ type: 'remove', reporter: peer.key, peers: rm.filter((p) => typeof p === 'string') });
    }
  }

  /**
   * Register a listener for peer topology changes.
   * @param {function} callback Called with {type, reporter, peers}
   * @returns {function} Unsubscribe function
   */
  onPeerTopologyChange(callback) {
    this.#peerExchangeListeners.push(callback);
    return () => {
      const idx = this.#peerExchangeListeners.indexOf(callback);
      if (idx !== -1) this.#peerExchangeListeners.splice(idx, 1);
    };
  }

  /**
   * Notify topology change listeners.
   * @param {object} event
   * @private
   */
  #notifyListeners(event) {
    for (const fn of this.#peerExchangeListeners) {
      try { fn(event); } catch (e) { log.error(e); }
    }
  }

  /**
   * Compute the union of all reported peer sets on demand.
   * @returns {Set<string>}
   */
  get knownPeers() {
    const union = new Set();
    for (const entry of this.#peerTopology.values()) {
      for (const p of entry.outbound) union.add(p);
      for (const p of entry.inbound) union.add(p);
    }
    return union;
  }

  get peerTopologySize() {
    return this.#peerTopology.size;
  }

  /**
   * Get a specific reporter's topology entry.
   * @param {string} key - reporter peer key
   * @returns {{ outbound: Set<string>, inbound: Set<string> }|undefined}
   */
  getTopologyEntry(key) {
    return this.#peerTopology.get(key);
  }

  /**
   * Iterate over all unstable node entries.
   * @returns {IterableIterator<[string, {disconnects: number, firstDisconnect: number}]>}
   */
  unstableEntries() {
    return this.#unstableNodes.entries();
  }

  /**
   * Iterate over all peer topology entries.
   * @returns {IterableIterator<[string, {outbound: Set<string>, inbound: Set<string>}]>}
   */
  topologyEntries() {
    return this.#peerTopology.entries();
  }

  // --- Hash broadcast ---

  /**
   * Broadcast a messageHashPresent to all peers, using binary for capable peers.
   * @param {string} hexHash 40-char hex hash
   * @param {string} [excludeKey] Peer key to exclude
   */
  broadcastHash(hexHash, excludeKey, skip) {
    const binBuf = peerCodec.encodeHashPresent(hexHash);
    const jsonStr = JSON.stringify({ messageHashPresent: hexHash });
    for (const peer of this.#peers.values()) {
      if (excludeKey && peer.key === excludeKey) continue;
      if (skip?.has(peer.key)) continue;
      if (peer.remoteCapabilities.has('binaryMessages')) {
        peer.send(binBuf);
      } else {
        peer.send(jsonStr);
      }
    }
  }

  /**
   * Send a requestMessageHash to a specific peer, using binary if capable.
   * @param {string} peerKey ip:port
   * @param {string} hexHash 40-char hex hash
   */
  sendHashRequest(peerKey, hexHash) {
    const peer = this.#peers.get(peerKey);
    if (!peer) return;
    if (peer.remoteCapabilities.has('binaryMessages')) {
      peer.send(peerCodec.encodeHashRequest(hexHash));
    } else {
      peer.send(JSON.stringify({ requestMessageHash: hexHash }));
    }
  }

  /**
   * Get the reconnect count for a peer key.
   * @param {string} key - ip:port
   * @returns {number}
   */
  getReconnectCount(key) {
    return this.#reconnectCounts.get(key) || 0;
  }

  /**
   * Get the number of unstable node entries.
   * @returns {number}
   */
  get unstableCount() {
    return this.#unstableNodes.size;
  }

  /**
   * Get an unstable node entry by key.
   * @param {string} key - ip:port
   * @returns {{disconnects: number, firstDisconnect: number}|undefined}
   */
  getUnstableEntry(key) {
    return this.#unstableNodes.get(key);
  }

  /**
   * Set an unstable node entry directly (for testing).
   * @param {string} key - ip:port
   * @param {{disconnects: number, firstDisconnect: number}} entry
   */
  setUnstableEntry(key, entry) {
    this.#unstableNodes.set(key, entry);
  }

  /**
   * Check if an unstable node entry exists.
   * @param {string} key - ip:port
   * @returns {boolean}
   */
  hasUnstableEntry(key) {
    return this.#unstableNodes.has(key);
  }

  /**
   * Get a failed connection entry by key.
   * @param {string} key - ip:port
   * @returns {{attempts: number, lastAttempt: number}|undefined}
   */
  getFailedConnection(key) {
    return this.#failedConnections.get(key);
  }

  /**
   * Check if a failed connection entry exists.
   * @param {string} key - ip:port
   * @returns {boolean}
   */
  hasFailedConnection(key) {
    return this.#failedConnections.has(key);
  }

  /**
   * Check if a topology entry exists for a reporter.
   * @param {string} key - reporter peer key
   * @returns {boolean}
   */
  hasTopologyEntry(key) {
    return this.#peerTopology.has(key);
  }

  /**
   * Get the number of reconnect count entries.
   * @returns {number}
   */
  get reconnectCountsSize() {
    return this.#reconnectCounts.size;
  }

  /**
   * Get the number of registered peer exchange listeners.
   * @returns {number}
   */
  get peerExchangeListenerCount() {
    return this.#peerExchangeListeners.length;
  }

  /**
   * Get the pending adds/removes state — for testing debounce logic.
   * @returns {{ pendingAddsOutboundSize: number, pendingAddsInboundSize: number, pendingRemovesSize: number, hasPeerUpdateTimer: boolean }}
   */
  getPendingUpdateState() {
    return {
      pendingAddsOutboundSize: this.#pendingAdds.outbound.size,
      pendingAddsInboundSize: this.#pendingAdds.inbound.size,
      pendingRemovesSize: this.#pendingRemoves.size,
      hasPeerUpdateTimer: this.#peerUpdateTimer !== null,
    };
  }

  /**
   * Cancel the pending peer update timer and clear pending state — for testing.
   */
  cancelPendingUpdate() {
    if (this.#peerUpdateTimer) { clearTimeout(this.#peerUpdateTimer); this.#peerUpdateTimer = null; }
    this.#pendingAdds.outbound.clear();
    this.#pendingAdds.inbound.clear();
    this.#pendingRemoves.clear();
  }

  /**
   * Inject pending adds/removes and trigger the debounce timer — for testing.
   * @param {string[]} addOutbound
   * @param {string[]} addInbound
   * @param {string[]} removes
   */
  injectPendingUpdate(addOutbound, addInbound, removes) {
    for (const k of addOutbound) this.#pendingAdds.outbound.add(k);
    for (const k of addInbound) this.#pendingAdds.inbound.add(k);
    for (const k of removes) this.#pendingRemoves.add(k);
    this.#schedulePeerUpdate();
  }

  /**
   * Clear all peers — for testing only.
   */
  reset() {
    this.#handshaking.forEach((peer) => this.#dropHandshaking(peer, CLOSE_CODES.DUPLICATE_PEER, 'reset'));
    this.#peers.clear();
    this.#ephemeralPeers.clear();
    this.#ephemeralInbound.clear();
    this.#awaitingProof.clear();
    this.#inboundKeys.clear();
    this.#outboundKeys.clear();
    this.#reconnectQueue.clear();
    this.#unstableNodes.clear();
    this.#replacing.clear();
    this.#aboveThreshold = this.#syncPeerThreshold === 0;
    if (this.#aboveThreshold) this.peers.open('no peers are asked for');
    else this.peers.close('reset');
    this.#readNetwork();
    this.#ipGroupCounts.clear();
    this.#uniqueIps.clear();
    this.#failedConnections.clear();
    this.#pendingConnections.clear();
    this.#awaitingVerdict.clear();
    this.#reconnectCounts.clear();
    this.#peerTopology.clear();
    this.#peerExchangeListeners.length = 0;
    this.#pendingAdds.outbound.clear();
    this.#pendingAdds.inbound.clear();
    this.#pendingRemoves.clear();
    this.#ownSocketAddress = null;
    if (this.#peerUpdateTimer) { clearTimeout(this.#peerUpdateTimer); this.#peerUpdateTimer = null; }
    if (this.networkHealthMonitor) this.networkHealthMonitor.reset();
    this.#history = new Array(HISTORY_BUFFER_SIZE);
    this.#historyIndex = 0;
    this.#historyCount = 0;
  }
}

// Singleton export
const peerManager = new FluxPeerManager();

// The connections this node holds right now, by direction, and the address it
// knows itself by - harness-only, see fluxEventBus.js.
fluxEventBus.snapshot('peers', () => {
  const describe = (peer) => ({
    ip: peer.ip,
    port: String(peer.port),
    source: peer.source,
    alive: peer.isAlive,
    connectedAt: peer.connectedAt,
    connectionId: peer.connectionId,
    authenticated: Boolean(peer.link?.authenticated),
    linkFailed: peer.link?.failed ?? null,
    handshaking: peer.handshaking,
  });
  // A connection whose link handshake has not settled is held, by direction,
  // though it has not joined the peer set.
  const handshaking = [...peerManager.handshakingValues()];
  return {
    self: peerManager.getOwnSocketAddress(),
    outbound: [...peerManager.outboundValues(), ...handshaking.filter((p) => p.direction === DIRECTION.OUTBOUND)].map(describe),
    inbound: [...peerManager.inboundValues(), ...handshaking.filter((p) => p.direction === DIRECTION.INBOUND)].map(describe),
    // Temporary connections other nodes opened to ask this one, held apart from both.
    temporaryInbound: [...peerManager.ephemeralInboundValues()].map(describe),
  };
});

module.exports = {
  FluxPeerManager, peerManager, CLOSE_CODES, PEER_SOURCE, DIRECTION, FLUX_VERSION, FLUX_CAPABILITIES, isValidPeerKey,
};
