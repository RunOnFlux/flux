const { EventEmitter } = require('node:events');
const config = require('config');
const { FluxController } = require('./fluxController');
const { normalizeSocketAddress, ipsMatch, extractPort } = require('./socketAddressUtils');

const log = require('../../lib/log');
const fluxEventBus = require('./fluxEventBus');

/**
 * The Fluxnode as returned by fluxd
 * @typedef {{
 *   collateral: string,
 *   txhash: string,
 *   outidx: number,
 *   ip: string,
 *   network: string,
 *   added_height: number,
 *   confirmed_height: number,
 *   last_confirmed_height: number,
 *   last_paid_height: number,
 *   tier: string,
 *   payment_address: string,
 *   pubkey: string,
 *   activesince: string,
 *   lastpaid: string,
 *   amount: string,
 *   rank: number
 * }} Fluxnode
 */

class NetworkStateManager extends EventEmitter {
  // Under the block time. A fetch finishes a moment after its block, so the next block
  // arrives a moment under a block time later, and a floor of a whole block time would
  // skip every other block.
  static #minFetchIntervalMs = config.networkState.minFetchIntervalMs;

  // The reporter of a link this node authenticated itself.
  static SELF_REPORTED = 'self';

  /**
   * @type {Array<Fluxnode>}
   */
  #state = [];

  #pubkeyIndex = new Map();

  #socketAddressIndex = new Map();

  // A node by its collateral, `<txhash>:<outidx>`: its name, which neither its
  // address nor its keys change.
  #collateralIndex = new Map();

  // Which nodes are known to be Arcane, held against the node entries
  // themselves: by the key of the peer that reported the node as one of its
  // authenticated links, or SELF_REPORTED for a link this node authenticated.
  // A mark is bounded by the node list and leaves with its node; a rebuild
  // carries each over by address.
  #arcaneReporter = new WeakMap();

  #controller = new FluxController();

  #started = false;

  // Counts the calls to stop(): a fetch or a start() that began before a stop
  // populates and arms nothing.
  #stops = 0;

  #fetchQueued = false;

  #lastFetchTime = BigInt(0);

  /**
   * @type {(() => Promise) | null}
   */
  #onStartComplete = null;

  /**
   * @type {Promise<void>}
   */
  waitStarted = new Promise((resolve) => {
    if (this.#onStartComplete) {
      resolve();
      return;
    }

    this.#onStartComplete = () => {
      resolve();
      this.#onStartComplete = () => Promise.resolve();
    };
  });

  /**
   * Whether a fetch has completed, so that what the indexes hold is what this
   * node knows about the fleet - as distinct from having populated them, which
   * an empty fleet never does.
   */
  #answerable = false;

  /**
   * @type {(() => void) | null}
   */
  #onAnswerable = null;

  /**
   * @type {Promise<void>}
   */
  #answerableWait = new Promise((resolve) => {
    this.#onAnswerable = () => {
      resolve();
      this.#onAnswerable = () => {};
    };
  });

  /**
   * @type { "polling" | "subscription" }
   */
  #updateTrigger = 'subscription';

  /**
   * @type {()=>Promise<Array<Fluxnode>>}
   */
  #stateFetcher;

  /**
   * @type {EventEmitter | nulll}
   */
  #stateEmitter = null;

  /**
   * @type {()=>Promise<void> | null}
   */
  #boundEventHandler = null;

  /**
   * The newest block that arrived inside the fetch interval, read when it ends;
   * null when none waits
   */
  #deferredBlock = null;

  /**
   * The newest block that arrived while a fetch ran, read once it has finished
   */
  #queuedBlock = null;

  /**
   * Blocks in the order they arrived: the count so far, the place of the deferred
   * block, and the place of the newest block a started fetch covers. A fetch reads
   * the list as it is when it starts, so it covers every block that arrived before.
   */
  #blocksArrived = 0;

  #deferredArrival = 0;

  #coveredArrival = 0;

  /**
   * Until we get onto NodeJS > 17.0.0 - we need this. I.e. we have no
   * structured clone
   */
  static deepClone(target) {
    function replacer(_key, value) {
      if (value instanceof Map) {
        return {
          dataType: 'Map',
          payload: Array.from(value.entries()),
        };
      }
      return value;
    }
    function reviver(_key, value) {
      if (typeof value === 'object' && value !== null) {
        if (value.dataType === 'Map') {
          return new Map(value.payload);
        }
      }
      return value;
    }

    const asString = JSON.stringify(target, replacer);
    const clone = JSON.parse(asString, reviver);

    return clone;
  }

  /**
   *
   * @param {()=>Promise<Array<Fluxnode>>} stateFetcher
   * @param {{intervalMs?: number}} options
   */
  constructor(stateFetcher, options = {}) {
    super();

    if (!stateFetcher || typeof stateFetcher !== 'function') {
      throw new Error('State fetcher function is mandatory');
    }

    this.#stateFetcher = stateFetcher;
    this.intervalMs = options.intervalMs || 120_000;
    this.stateEvent = options.stateEvent || null;
    this.progressEvent = options.progressEvent || null;
    this.#stateEmitter = options.stateEmitter || null;

    if (this.#stateEmitter && !this.stateEvent) {
      throw new Error('The State Event is mandatory when state emitter is used');
    }

    this.#controller.addLock('fetcher');
  }

  get lastFetchElapsedMs() {
    const now = process.hrtime.bigint();

    const elapsedMs = Number(now - this.#lastFetchTime) / 1_000_000;

    return elapsedMs;
  }

  get canFetch() {
    const canFetch = this.lastFetchElapsedMs > NetworkStateManager.#minFetchIntervalMs;

    return canFetch;
  }

  get remainingFetchSeconds() {
    const remainingSec = (NetworkStateManager.#minFetchIntervalMs - this.lastFetchElapsedMs)
      / 1_000;

    const rounded = Math.round((remainingSec + Number.EPSILON) * 100) / 100;

    return rounded;
  }

  get updateTrigger() {
    return this.#updateTrigger;
  }

  get indexesReady() {
    return !this.#controller.lock.locked;
  }

  get waitIndexesReady() {
    return this.#controller.lock.waitReady();
  }

  /**
   * Resolves once a lookup can be answered truthfully.
   *
   * A node list has three conditions, not two. Never fetched: the node cannot
   * answer, and the indexing lock is free at that point, so waiting on that
   * alone reads an empty index and reports every node absent - the answer a
   * node gives about a peer it has simply not heard of yet. Fetched and empty:
   * it can answer, and "absent" is the truth. Fetched and populated: it answers
   * from the index. Only the first of those waits.
   *
   * The indexing wait then still earns its place: mid-rebuild it costs ~10ms
   * and returns the newer state.
   * @returns {Promise<void>}
   */
  async #waitAnswerable() {
    if (!this.#answerable) await this.#answerableWait;

    await this.waitIndexesReady;
  }

  /**
   * Marks the node able to answer questions about the fleet: a fetch has come
   * back and the indexes hold what it returned.
   * @returns {void}
   */
  #markAnswerable() {
    this.#answerable = true;

    if (this.#onAnswerable) this.#onAnswerable();
  }

  /**
   * Releases anything waiting to be able to answer. Called when the manager
   * stops, where no fetch is coming and a waiter would never return.
   * @returns {void}
   */
  #releaseWaiters() {
    if (this.#onStartComplete) this.#onStartComplete();

    this.#markAnswerable();
  }

  get nodeCount() {
    return this.#state.length;
  }

  get started() {
    return this.#started;
  }

  get fetchRunning() {
    const fetchLock = this.#controller.getLock('fetcher');

    return fetchLock.locked;
  }

  get fetchQueued() {
    return this.#fetchQueued;
  }

  get waitFetchComplete() {
    const fetchLock = this.#controller.getLock('fetcher');

    return fetchLock.waitReady({ waitAll: true });
  }

  /**
   * Index map. Has to be a getter and not a field, as the field doesn't update
   * the reference.
   */
  get #indexes() {
    return {
      pubkey: this.#pubkeyIndex,
      socketAddress: this.#socketAddressIndex,
      collateral: this.#collateralIndex,
    };
  }

  #setIndexes(pubkeyIndex, socketAddressIndex, collateralIndex) {
    this.#pubkeyIndex = pubkeyIndex;
    this.#socketAddressIndex = socketAddressIndex;
    this.#collateralIndex = collateralIndex;
  }

  async #buildIndexes(nodes) {
    // if we are building an index already, just wait for it to finish.
    // maybe look at cancelling it in future.
    await this.#controller.lock.enable();

    const nodeCount = nodes.length;

    const pubkeyIndex = new Map();
    const socketAddressIndex = new Map();
    const collateralIndex = new Map();
    const previousIndex = this.#socketAddressIndex;
    const arcaneReporter = this.#arcaneReporter;

    function iterIndexes(startIndex, callback) {
      const endIndex = startIndex + 1000;
      const chunk = nodes.slice(startIndex, endIndex);

      chunk.forEach((node) => {
        const nodesByPubkey = pubkeyIndex.get(node.pubkey)
          || pubkeyIndex.set(node.pubkey, new Map()).get(node.pubkey);

        nodesByPubkey.set(node.ip, node);
        // Canonicalise the socketAddress key: the daemon list may carry a
        // default-port node as either "ip" or "ip:16127". normalizeSocketAddress
        // appends the default port only to a bare ip; explicit (UPnP) ports pass
        // through unchanged. Lookups normalize the same way, so both forms resolve.
        const socketAddress = normalizeSocketAddress(node.ip);
        socketAddressIndex.set(socketAddress, node);
        collateralIndex.set(`${node.txhash}:${Number(node.outidx)}`, node);
        const previous = previousIndex.get(socketAddress);
        const reporter = previous && arcaneReporter.get(previous);
        if (reporter) arcaneReporter.set(node, reporter);
      });

      if (endIndex >= nodeCount) {
        callback();
        return;
      }

      setImmediate(iterIndexes.bind(this, endIndex, callback));
    }

    // Yield to the event queue here, this way we are only ever doing O(1000),
    // instead of O(n). With around 13k nodes, this was taking on average 8ms.
    // I.e. the event queue was blocked for 8ms. Now we yield. I was using a
    // worker here, but overkill for what we are doing.

    return new Promise((resolve) => {
      iterIndexes(0, () => {
        this.#setIndexes(pubkeyIndex, socketAddressIndex, collateralIndex);
        this.#controller.lock.disable();
        resolve();
      });
    });
  }

  /**
   * Walks the socketAddress index from a random offset and answers with the
   * first node the rule accepts, or null when none does.
   *
   * One walk, because the two questions callers ask differ only in what they
   * exclude: "another node", and "a node that can see me from outside". When we
   * build the indexes we could also store the keys in an array, but that is
   * another array to keep in memory - O(n) here against O(1) for an array index
   * is probably the right trade.
   *
   * It answers null rather than reaching for a neighbouring entry when nothing
   * qualifies. The previous form took "the one before, or else the next" without
   * checking either existed, so a single-node fleet threw where it should have
   * said absent - and absent is a case every caller already handles, because an
   * empty index has always returned it.
   *
   * @param {(socketAddress: string, node: object) => boolean} acceptable
   * @returns {Promise<string | null>} A random socketAddress from the map
   */
  async #randomSocketAddressWhere(acceptable) {
    await this.#waitAnswerable();

    const indexSize = this.#socketAddressIndex.size;

    if (!indexSize) return null;

    const offset = Math.floor(Math.random() * indexSize);

    let position = 0;
    let firstAcceptable = null;

    // eslint-disable-next-line no-restricted-syntax
    for (const node of this.#socketAddressIndex.values()) {
      const { ip: socketAddress } = node;

      if (acceptable(socketAddress, node)) {
        if (position >= offset) return socketAddress;
        if (firstAcceptable === null) firstAcceptable = socketAddress;
      }

      position += 1;
    }

    // Everything acceptable sat before the offset, so wrap to the first of them.
    return firstAcceptable;
  }

  /**
   * A random node that is not this one.
   *
   * For talking to a peer or fetching from one, where a Flux node behind our own
   * router is a perfectly good answer.
   *
   * @param {string} localSocketAddress The ip:port of this node
   * @returns {Promise<string | null>} A random socketAddress from the map
   */
  async getRandomSocketAddress(localSocketAddress) {
    return this.#randomSocketAddressWhere(
      (socketAddress) => socketAddress !== localSocketAddress,
    );
  }

  /**
   * A random node that can observe this one from OUTSIDE its address.
   *
   * For asking a peer what our address looks like from where it stands. A node
   * sharing our public address is not outside it - its packets never leave the
   * router - so whatever it can or cannot reach says nothing about what the
   * internet can reach, which is the only question being asked. That holds
   * however the router behaves; it is not a claim about hairpinning.
   * Excluded here rather than at each caller, because the callers that need it
   * are not the only ones drawing a peer and one of them already had to write
   * the check by hand.
   *
   * Answers null when every other node shares our address, which is the honest
   * answer: there is nobody who could tell us. The caller decides what that
   * means; for the port test it means nothing was learned.
   *
   * `exclude` is how a caller asks for ANOTHER observer rather than another
   * draw: a redraw that can return the peer just asked is not a second opinion,
   * and a caller counting distinct witnesses would never reach two.
   *
   * `port` restricts the draw to nodes whose API listens on that port.
   *
   * @param {string} localSocketAddress The ip:port of this node
   * @param {{exclude?: Array<string>, port?: number}} [options] Addresses
   *   already asked, and the API port the observer must have
   * @returns {Promise<string | null>} A random socketAddress from the map
   */
  async getRandomExternalObserver(localSocketAddress, { exclude = [], port = null } = {}) {
    return this.#randomSocketAddressWhere(
      (socketAddress) => !ipsMatch(socketAddress, localSocketAddress)
        && !exclude.some((asked) => ipsMatch(socketAddress, asked))
        && (port === null || extractPort(socketAddress) === port),
    );
  }

  /**
   * Mark a listed node as Arcane, as reported by `reporter`. A node already
   * marked keeps its mark, except that this node's own authenticated link
   * replaces another's report.
   * @param {string} socketAddress
   * @param {string} reporter The reporting peer's key, or SELF_REPORTED.
   * @returns {boolean} Whether the node is listed.
   */
  markArcane(socketAddress, reporter) {
    const node = this.#socketAddressIndex.get(normalizeSocketAddress(socketAddress));
    if (!node) return false;
    if (!this.#arcaneReporter.has(node) || reporter === NetworkStateManager.SELF_REPORTED) {
      this.#arcaneReporter.set(node, reporter);
    }
    return true;
  }

  /**
   * Take a listed node's Arcane mark away: its link did not authenticate.
   * @param {string} socketAddress
   */
  unmarkArcane(socketAddress) {
    const node = this.#socketAddressIndex.get(normalizeSocketAddress(socketAddress));
    if (node) this.#arcaneReporter.delete(node);
  }

  /**
   * A peer's report of its authenticated links replaces its previous one: its
   * earlier marks go, and the listed nodes it names now are marked.
   * @param {string} reporter
   * @param {string[]} socketAddresses
   * @returns {number} How many of them are listed and now carry a mark.
   */
  replaceArcaneReport(reporter, socketAddresses) {
    // eslint-disable-next-line no-restricted-syntax
    for (const node of this.#socketAddressIndex.values()) {
      if (this.#arcaneReporter.get(node) === reporter) this.#arcaneReporter.delete(node);
    }
    return socketAddresses.filter((socketAddress) => this.markArcane(socketAddress, reporter)).length;
  }

  /**
   * A random listed node marked Arcane, other than this one.
   * @param {string} localSocketAddress
   * @param {(socketAddress: string, reporter: string) => boolean} [avoid]
   * @returns {Promise<{socketAddress: string, reporter: string}|null>}
   */
  async getRandomArcaneSocketAddress(localSocketAddress, avoid = () => false) {
    const socketAddress = await this.#randomSocketAddressWhere((candidate, node) => {
      const reporter = this.#arcaneReporter.get(node);
      return Boolean(reporter) && candidate !== localSocketAddress && !avoid(candidate, reporter);
    });
    if (!socketAddress) return null;
    const node = this.#socketAddressIndex.get(normalizeSocketAddress(socketAddress));
    return { socketAddress, reporter: this.#arcaneReporter.get(node) };
  }

  /**
   *
   * @param {{sort?: boolean}} options
   */
  state(options = {}) {
    const sort = options.sort || false;

    const clone = Array.from(this.#state);

    if (!sort) return clone;

    // A total order: ascending by the block a node joined in, then descending
    // by txhash, then ascending by output index, for collaterals one transaction
    // funded. Nodes that joined in the same block must come out in the same
    // order on every call, or the deterministic peers drawn from this list move
    // between them on each discovery pass.
    clone.sort((a, b) => {
      if (a.added_height > b.added_height) return 1;
      if (b.added_height > a.added_height) return -1;
      if (b.txhash > a.txhash) return 1;
      if (a.txhash > b.txhash) return -1;
      return Number(a.outidx) - Number(b.outidx);
    });

    return clone;
  }

  reset() {
    this.#stateEmitter = null;
    this.#pubkeyIndex = new Map();
    this.#socketAddressIndex = new Map();
    this.#collateralIndex = new Map();
    this.#state = [];
    // Back to un-started, which is the whole point of this method: the indexes
    // above are empty again, so the manager must not go on saying it can answer
    // from them. stop() releases anyone already waiting before it gets here, so
    // rewinding cannot strand them - it only means the next start() has to
    // fetch before anyone is answered, exactly as a freshly built one does.
    this.#answerable = false;
    this.#answerableWait = new Promise((resolve) => {
      this.#onAnswerable = () => {
        resolve();
        this.#onAnswerable = () => {};
      };
    });
    this.#started = false;
  }

  /**
   *
   * @param {number?} blockHeight The block the read is for, when a block asked for it
   * @returns {Promise<void>}
   */
  async fetchNetworkState(blockHeight = null) {
    // always use monotonic clock for any elapsed times
    const start = process.hrtime.bigint();
    const stops = this.#stops;
    const populated = Boolean(this.#state.length);

    let state = [];

    // on start, we loop until we have started. Then we only try fetch
    // once - if it fails, we give up (and let it retry on the next block)

    do {
      if (this.#controller.aborted) break;

      const fetchStart = process.hrtime.bigint();
      const fetchLock = this.#controller.getLock('fetcher');

      // eslint-disable-next-line no-await-in-loop
      await fetchLock.enable();
      // eslint-disable-next-line no-await-in-loop
      state = await this.#stateFetcher().catch((err) => {
        log.warn(`Network state fetcher error: ${err.message}`);
        return [];
      });
      fetchLock.disable();

      const fetchEnd = process.hrtime.bigint();

      this.#lastFetchTime = fetchEnd;

      const fetchElapsed = Number(fetchEnd - fetchStart) / 1_000_000;

      const rounded = Math.round((fetchElapsed + Number.EPSILON) * 100) / 100;

      const elapsedMsg = `Network state fetch finished, elapsed: ${rounded} ms`;
      // We run first time without a blockheight, only on events do we get the height
      const blockMsg = blockHeight ? `. Block height: ${blockHeight}` : '';
      log.info(elapsedMsg + blockMsg);

      if (!state.length) {
        // An empty list is an answer, so lookups stop waiting here even though
        // the loop keeps asking - it retries for a fleet, not for the ability
        // to say there isn't one.
        this.#markAnswerable();
        // eslint-disable-next-line no-await-in-loop
        await this.#controller.sleep(15_000);
      }
    } while (!populated && !state.length);

    if (state.length && this.#stops === stops) {
      this.#state = state;

      const indexStart = process.hrtime.bigint();

      await this.#buildIndexes(this.#state);

      const indexElapsed = Number(process.hrtime.bigint() - indexStart) / 1_000_000;

      const rounded = Math.round((indexElapsed + Number.EPSILON) * 100) / 100;

      const pubkeySize = this.#pubkeyIndex.size;
      const socketAddressSize = this.#socketAddressIndex.size;

      log.info(
        'Network State Indexes created, nodes found: '
        + `${state.length}, elapsed: ${rounded} ms`,
      );

      log.info(
        `pubkeyIndexSize: ${pubkeySize}, socketAddressSize: ${socketAddressSize}`,
      );

      // after the build, never before it: between the fetch returning and the
      // indexes being swapped in, the index a waiter would read is still empty
      this.#markAnswerable();

      if (!populated) {
        this.emit('populated');
        if (this.#onStartComplete) this.#onStartComplete();
        this.#started = true;
      }

      this.emit('updated', blockHeight);
    }

    const elapsed = Number(process.hrtime.bigint() - start) / 1000000;

    // min sleep period is 1s
    const sleepMs = Math.max(1_000, this.intervalMs - elapsed);
    return sleepMs;
  }

  #startPolling() {
    this.#controller.startLoop(this.fetchNetworkState.bind(this));
  }

  #startEventEmitter() {
    // A block that cannot be read at once - inside the fetch interval, or while a
    // fetch runs - is read when it can be, and a later block arriving meanwhile takes
    // its place: one read covers both, made for the newest.
    const handler = async (blockHeight) => {
      let height = blockHeight;
      this.#blocksArrived += 1;

      if (!this.canFetch) {
        const waiting = this.#deferredBlock !== null;
        this.#deferredBlock = blockHeight;
        this.#deferredArrival = this.#blocksArrived;
        this.emit('deferred', blockHeight);
        if (waiting) return;
        log.info(
          `Block ${blockHeight} inside the fetch interval - node list read `
          + `in ${this.remainingFetchSeconds}s`,
        );
        const woke = await this.#controller
          .sleep(NetworkStateManager.#minFetchIntervalMs - this.lastFetchElapsedMs)
          .then(() => true, () => false);
        if (woke) await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.NETWORKSTATE_BEFORE_DEFERRED_READ);
        height = this.#deferredBlock;
        this.#deferredBlock = null;
        // A fetch started since the block arrived has read it already.
        if (!woke || this.#deferredArrival <= this.#coveredArrival) return;
      }

      if (this.#fetchQueued) {
        this.#queuedBlock = height;
        log.info(`Block ${height} received while a fetch is queued - read with it`);

        return;
      }

      if (this.fetchRunning) {
        log.info(`Block ${height} received while fetching - queueing the next fetch`);

        this.#fetchQueued = true;
        this.#queuedBlock = height;
        await this.waitFetchComplete;
        height = this.#queuedBlock;
        this.#fetchQueued = false;
        this.#queuedBlock = null;
      }

      this.#coveredArrival = this.#blocksArrived;
      await this.fetchNetworkState(height);
    };

    this.#boundEventHandler = handler;

    this.#stateEmitter.on(this.stateEvent, handler);
    if (this.progressEvent) {
      this.#stateEmitter.on(this.progressEvent, handler);
    }
  }

  async start() {
    const stops = this.#stops;
    await this.fetchNetworkState();
    await this.waitStarted;

    // Only a manager that got its list, and has not been stopped since this
    // start began, runs a loop to keep it fresh. The abort flag cannot be read
    // for it: abort() installs a fresh AbortController on its way out.
    if (this.#stops !== stops || !this.#started) return;

    const updater = this.#stateEmitter && this.stateEvent
      ? this.#startEventEmitter
      : this.#startPolling;

    updater.bind(this)();
  }

  async stop() {
    this.#stops += 1;
    await this.#controller.abort();

    this.#releaseWaiters();

    if (this.#stateEmitter && this.#boundEventHandler) {
      this.#stateEmitter.removeListener(this.stateEvent, this.#boundEventHandler);
      if (this.progressEvent) {
        this.#stateEmitter.removeListener(this.progressEvent, this.#boundEventHandler);
      }
      this.#boundEventHandler = null;
    }

    this.reset();
  }

  /**
   * Find node(s) in the fluxnode network state by pubkey, socketAddress or collateral
   *
   * @param {string} filter pubkey, socketAddress (ip:port) or collateral (txhash:outidx)
   * @param {"pubkey" | "socketAddress" | "collateral"} type
   * @returns {Promise<Map<string, Fluxnode>> | Fluxnode | null>} Clone of the state
   */
  async search(filter, type) {
    const invalidInput = !filter || typeof filter !== 'string' || typeof type !== 'string';

    if (invalidInput) return null;

    if (!Object.keys(this.#indexes).includes(type)) return null;

    await this.#waitAnswerable();

    const key = type === 'socketAddress' ? normalizeSocketAddress(filter) : filter;
    const cached = this.#indexes[type].get(key);
    const clone = cached ? NetworkStateManager.deepClone(cached) : null;

    return clone;
  }

  /**
   * Verify if node is in network state. Filter by either pubkey or socketAddress
   *
   * @param {string} filter pubkey, socketAddress (ip:port) or collateral (txhash:outidx)
   * @param {"pubkey" | "socketAddress" | "collateral"} type
   * @returns {Promise<boolean>} If the target exists in the state
   */
  async includes(filter, type) {
    if (!filter) return false;
    if (!Object.keys(this.#indexes).includes(type)) return false;

    await this.#waitAnswerable();

    const key = type === 'socketAddress' ? normalizeSocketAddress(filter) : filter;
    const found = this.#indexes[type].has(key);

    return found;
  }
}

async function main() {
  // eslint-disable-next-line global-require
  const daemonServiceFluxnodeRpcs = require('../daemonService/daemonServiceFluxnodeRpcs');

  const fetcher = async (filter = null) => {
    const options = { params: { useCache: false, filter }, query: { filter: null } };

    const res = await daemonServiceFluxnodeRpcs.viewDeterministicFluxNodeList(options);

    if (res.status === 'success') {
      return res.data;
    }
    console.log('fetcher says no');
    return [];
  };

  const network = new NetworkStateManager(fetcher, { intervalMs: 120_000, zmqEndpoint: 'tcp://127.0.0.1:28332' });
  network.on('updated', () => {
    console.log('received updated event');
  });
  network.on('populated', async () => {
    console.log('received populated event');
    console.log('Search result populated:', await network.search('212.71.244.159:16137', 'socketAddress'));
  });
  network.start();
  setInterval(async () => {
    // await network.search('212.71.244.159:16137', 'socketAddress');
    console.log('Search pubkey:', await network.search('045ae66321cfc172086d79252323b6cd4b83460e580e88f220582affda8a83b3ec68078ad80f7e465c42c3ef9bc01b912b3663e2ba09057bc43fbedf0afa9f3864', 'pubkey'));
  }, 5_000);
}

if (require.main === module) {
  main();
}

module.exports = { NetworkStateManager };

// interesting stuff:

// 6 nodes with no ip address

// ~ 420ms fetch time (on localhost) ~ 8.2Mb i/o. Not sure if this is time for fluxd
// to generate the list, or for the actual i/o on localhost.

// ~ 20ms to build cache. This was 8ms under no load, so obviously, yielding
// to the event queue is a good thing as there is other work to be done.

// if we need to search... we wait for indexes. What about if fetching?
// do we try for a search without waiting, then if a cache miss, we wait for
// the search to finish?

// fetching state
// Fetch finished, elapsed ms: 418.639369
// Nodes found: 13047
// Setting state and indexes
// pubkeyIndexSize: 3011
// socketAddressIndexSize: 13041
// Indexes created, elapsed ms: 18.25089
// New Flux App Removed message received.
