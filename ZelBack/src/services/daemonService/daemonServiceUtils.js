const os = require('node:os');
const path = require('node:path');
const log = require('../../lib/log');
const asyncLock = require('../utils/asyncLock');
const fluxRpc = require('../utils/fluxRpc');
const daemonConfig = require('../utils/daemonConfig');
const fluxdCredentials = require('./fluxdCredentials');
const fluxEventBus = require('../utils/fluxEventBus');
const ownCollateral = require('../utils/ownCollateral');
const daemonNodeKey = require('./daemonNodeKey');
const serviceHelper = require('../serviceHelper');
const messageHelper = require('../messageHelper');

const config = require('config');
const cacheGroups = require('../utils/cacheGroups');
const cacheManager = require('../utils/cacheManager').default;

let fluxdConfig = null;
let fluxdClient = null;
// What fluxd reports about itself: fluxdIndexes {name: info} from getindexinfo,
// fluxdZmq {type: address} from getzmqnotifications. Null until fluxd first
// reports them, and beside a fluxd that has no such command, where flux.conf
// answers; each later report replaces them, so once known they stay known.
let fluxdIndexes = null;
let fluxdZmq = null;
let fluxdWait = null;
// Why the current wait for fluxd has not ended; null while no wait is running.
let fluxdWaitingFor = null;
let fluxdLogin = null;
// The directory of fluxd's sockets while FluxOS cannot open its own there; null otherwise.
let fluxdSocketsShut = null;
const FLUXD_POLL_MS = 5000;
const FLUXD_LOG_MS = 60000;
const RPC_IN_WARMUP = -28;
const RPC_METHOD_NOT_FOUND = -32601;
const FLUXD_RPC_PORT_UNPUBLISHED = 'FLUXD_RPC_PORT_UNPUBLISHED';
// A call that reached no fluxd: no listener on the port, no socket at the path,
// or a socket that is not this process's to open.
const FLUXD_UNREACHED = new Set(['ECONNREFUSED', 'ENOENT', 'EACCES']);

/**
 * AsyncLock used to limit concurrent calls to the Daemon RPC endpoint.
 * Semaphore with 5 slots to prevent a single long-running RPC (e.g.
 * createConfirmationTransaction) from blocking unrelated RPCs like loginPhrase.
 */
const lock = new asyncLock.AsyncLock(5);

// The cached answers that a block changes: fluxd's own, kept here, and those of the /daemon
// routes that give them.
const CHAIN_TIP_CACHE_GROUP = 'chainTip';

const cache = cacheManager.daemonGenericCache;
const rawTxCache = cacheManager.daemonTxCache;
const blockCache = cacheManager.daemonBlockCache;

/**
 * Parse flux.conf into the module's config. A node with no flux.conf FluxOS can
 * read has an empty one: what fluxd publishes and reports is then all there is.
 *
 * Published only once it is parsed. Assigning first left a window in which the config was
 * set and empty, so a caller arriving during the read took it for a file with nothing in it.
 * @returns {Promise<void>}
 */
async function readDaemonConfig() {
  const parsed = new daemonConfig.DaemonConfig();
  await parsed.parseConfig();
  fluxdConfig = parsed;
}

/**
 * Parse flux.conf if nothing has yet.
 *
 * flux.conf is a local file and reading it involves no daemon at all - but until this was
 * something a caller could ask for, it was parsed only as a side effect of building the RPC
 * client. Anything that wanted a config value before the first RPC read undefined, and that
 * looked exactly like the daemon being down.
 * @returns {Promise<void>}
 */
async function ensureConfigLoaded() {
  // Two callers arriving before either finishes both parse the file. Left alone: they read
  // the same local file and write the same result, so it costs one duplicate parse at boot.
  if (!fluxdConfig) await readDaemonConfig();
}

/**
 * Whether fluxd authenticates this node's RPC with its cookie: beside any fluxd
 * whose flux.conf sets no rpcpassword, as fluxd then uses only its cookie.
 * @returns {boolean}
 */
function usesRpcCookie() {
  return !fluxdConfig?.rpcpassword;
}

/**
 * Where fluxd writes its RPC cookie: where fluxd publishes that it does;
 * otherwise flux.conf's rpccookiefile, a relative one inside fluxd's data
 * directory, or that directory's .cookie.
 * @param {{rpccookie: string|null}|null} published What fluxd publishes now.
 * @returns {string}
 */
function rpcCookieFile(published) {
  if (published?.rpccookie) return published.rpccookie;
  const datadir = fluxdConfig.dataDir;
  const configured = fluxdConfig.get('rpccookiefile');
  if (!configured) return path.join(datadir, '.cookie');
  return path.isAbsolute(configured) ? configured : path.join(datadir, configured);
}

/**
 * Where fluxd's RPC server listens: the port fluxd publishes; otherwise
 * flux.conf's rpcport, or the network's default beside a flux.conf that names
 * none.
 * @param {{rpcport: number|null}|null} published What fluxd publishes now.
 * @returns {number}
 * @throws {Error} code FLUXD_RPC_PORT_UNPUBLISHED where fluxd publishes no port
 *   and there is no flux.conf: a fluxd that publishes itself is not running.
 */
function fluxdRpcPort(published) {
  if (published?.rpcport) return published.rpcport;
  if (!fluxdConfig.pathResolved) {
    throw Object.assign(new Error(`fluxd has not published its RPC port in ${fluxdCredentials.FLUXD_FILE}`), { code: FLUXD_RPC_PORT_UNPUBLISHED });
  }
  return fluxdConfig.rpcport || config.daemon.rpcport;
}

/**
 * Builds the client fluxd is called through, from what is known about fluxd now:
 * over the socket fluxd serves to FluxOS where there is one this process may
 * open, and over TCP with a login elsewhere.
 * @returns {Promise<fluxRpc.FluxRpc>}
 * @throws {Error} as fluxdRpcPort, or when the login cannot be read.
 */
async function buildFluxdClient() {
  await ensureConfigLoaded();
  const published = await fluxdCredentials.readPublished();

  const socketPath = await fluxdCredentials.fluxosSocket(published);
  fluxdSocketsShut = !socketPath && published?.rpcsockets ? published.rpcsockets : null;
  if (socketPath) {
    fluxdClient = new fluxRpc.FluxRpc('http://localhost', { socketPath, timeout: 40_000 });
    return fluxdClient;
  }
  if (fluxdSocketsShut) {
    log.error(`fluxd serves its sockets in ${fluxdSocketsShut} and FluxOS cannot open its own there: calling fluxd over TCP, where it certifies nothing`);
  }

  const rpcPort = fluxdRpcPort(published);

  // With no cookie yet (fluxd not started) the client sends no login, fluxd
  // answers 401, and the next call reads the cookie again.
  const auth = usesRpcCookie()
    ? await fluxdCredentials.readRpcCookie(rpcCookieFile(published))
    : { username: fluxdConfig.rpcuser || 'rpcuser', password: fluxdConfig.rpcpassword };

  const rpcHost = config.daemon.host;
  const client = new fluxRpc.FluxRpc(`http://${rpcHost}:${rpcPort}`, {
    auth, timeout: 40_000,
  });

  fluxdClient = client;

  return client;
}

/**
 * Has the calls after this one go where fluxd publishes itself now, when that is
 * not where the client calls: a fluxd that began or stopped serving FluxOS's
 * socket since the client was built.
 * @returns {Promise<void>}
 */
async function followFluxd() {
  if (!fluxdClient) return;
  const published = await fluxdCredentials.readPublished().catch(() => null);
  const socketPath = await fluxdCredentials.fluxosSocket(published);
  if (socketPath !== fluxdClient.socketPath) await buildFluxdClient().catch(() => {});
}

/**
 * The directory fluxd serves its sockets in, while FluxOS cannot open its own
 * there: FluxOS runs under an account that is neither fluxd's nor in the
 * socket's group. fluxd is then called over TCP, where it certifies nothing.
 * @returns {string|null} Null where fluxd serves no sockets, or FluxOS is on its own.
 */
function socketsShut() {
  return fluxdSocketsShut;
}

/**
 * Logs in to fluxd again after it restarted: the cookie and the RPC port are read
 * again, and fluxd is asked about itself again (waitForFluxd) without holding up
 * the caller. Callers arriving together share one login.
 * @returns {Promise<void>}
 */
function loginAgain() {
  fluxdLogin ??= (async () => {
    fluxEventBus.count('fluxd:login');
    await buildFluxdClient();
    // eslint-disable-next-line no-use-before-define
    waitForFluxd();
  })().finally(() => { fluxdLogin = null; });
  return fluxdLogin;
}

/**
 * Runs `call` with the client. A call that reached nothing has the client built
 * again for the calls after it. fluxd writes a new cookie at each start, so a 401
 * on a node that logs in with the cookie means fluxd restarted: the call logs in
 * again (loginAgain) unless another call already has since this one began, and
 * is made once more.
 * @template T
 * @param {function(fluxRpc.FluxRpc): Promise<T>} call
 * @returns {Promise<T>}
 */
async function callFluxd(call) {
  const client = fluxdClient;
  try {
    return await call(client);
  } catch (error) {
    // Nothing answered where this client calls. fluxd may be down, or back and
    // reached another way: the next call goes where fluxd publishes itself now.
    if (FLUXD_UNREACHED.has(error.code)) {
      if (fluxdClient === client) await buildFluxdClient().catch(() => {});
      throw error;
    }
    if (client.socketPath || !usesRpcCookie() || error.status !== 401) throw error;
    if (fluxdClient === client) await loginAgain();
    return call(fluxdClient);
  }
}

/**
 * Takes this node's collateral and node key from fluxd's status, where fluxd names one.
 * @returns {Promise<void>}
 */
async function learnOwnIdentity() {
  const [status] = await callFluxd((client) => client.runBatch([{ method: 'getfluxnodestatus' }])).catch(() => [null]);
  ownCollateral.set(ownCollateral.fromStatus(status?.result));
  daemonNodeKey.take(status?.result);
}

/**
 * Waits until fluxd answers and has reported its indexes and ZMQ notifications,
 * or answered that it has no such command, asking every FLUXD_POLL_MS. What it
 * reports replaces what was held. Boot waits on this before the daemon is ready; a fluxd
 * restart starts it again. Concurrent callers share one wait.
 * @returns {Promise<number>} fluxd's block height.
 */
function waitForFluxd() {
  fluxdWait ??= (async () => {
    let lastLogAt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      let reason;
      try {
        // eslint-disable-next-line no-await-in-loop
        if (!fluxdClient) await buildFluxdClient();
        // Asked on its own: a fluxd that names the node before its chain has loaded
        // gives the node its identity while the calls below are still refused.
        // eslint-disable-next-line no-await-in-loop
        if (ownCollateral.get() === null) await learnOwnIdentity();
        const calls = [{ method: 'getblockcount' }, { method: 'getindexinfo' }, { method: 'getzmqnotifications' }];
        // eslint-disable-next-line no-await-in-loop
        const answers = await callFluxd((client) => client.runBatch(calls));
        const [count, indexes, zmq] = answers;
        // A fluxd with no such command reports nothing about itself: flux.conf answers.
        const unreported = (answer) => answer.error?.code === RPC_METHOD_NOT_FOUND;
        const failed = answers.find((answer) => answer.error && (answer === count || !unreported(answer)));
        if (!failed) {
          const height = count.result;
          if (!unreported(indexes)) fluxdIndexes = indexes.result;
          if (!unreported(zmq)) fluxdZmq = Object.fromEntries(zmq.result.map(({ type, address }) => [type, address]));
          log.info(`Daemon RPC available at block height ${height}`);
          fluxEventBus.publish('daemon:rpcAvailable', { height });
          return height;
        }
        reason = failed.error.code === RPC_IN_WARMUP
          ? failed.error.message
          : `${calls[failed.id].method}: ${failed.error.message}`;
      } catch (error) {
        reason = error.code === RPC_IN_WARMUP ? error.message : `daemon not reachable: ${error.message}`;
      }
      fluxdWaitingFor = reason;
      const now = Date.now();
      if (!lastLogAt || now - lastLogAt >= FLUXD_LOG_MS) {
        log.info(`Waiting for daemon RPC... (${reason})`);
        lastLogAt = now;
      }
      // eslint-disable-next-line no-await-in-loop
      await serviceHelper.delay(FLUXD_POLL_MS);
    }
  })().finally(() => {
    fluxdWait = null;
    fluxdWaitingFor = null;
  });
  return fluxdWait;
}

/**
 * Whether an answer is asked for by a height. A height names whichever block is
 * on fluxd's active chain at it, which a reorganisation changes; a block hash
 * names one block for ever. Such an answer is never kept.
 * @param {string} rpc
 * @param {Array} params
 * @returns {boolean}
 */
function askedByHeight(rpc, params) {
  if (rpc === 'getBlockHash') return true;
  if (rpc === 'getBlock') return !/^[0-9a-f]{64}$/i.test(String(params[0]));
  return false;
}

/**
 * Records that fluxd's chain has another tip: every answer drawn from the one before is let go,
 * and one still on its way from fluxd is not kept.
 * @returns {void}
 */
function chainTipMoved() {
  cache.clear();
  cacheGroups.changed(CHAIN_TIP_CACHE_GROUP);
}

/**
 * To execute a remote procedure call (RPC).
 * @param {string} rpc Remote procedure call.
 * @param {string[]} params RPC parameters.
 * @param {{useCache?: boolean}} options
 * @returns {object} Message.
 */
async function executeCall(rpc, params, options = {}) {
  const rpcparameters = params || [];
  const useCache = (options.useCache ?? true) && !askedByHeight(rpc, rpcparameters);

  if (!fluxdClient) {
    try {
      await buildFluxdClient();
    } catch (error) {
      return messageHelper.createErrorMessage(error.message, error.name, error.code);
    }
  }

  await lock.enable();

  let response;
  try {
    let data;

    if (useCache && rpc === 'getBlock') {
      data = blockCache.get(rpc + serviceHelper.ensureString(rpcparameters));
    } else if (useCache && rpc === 'getRawTransaction') {
      data = rawTxCache.get(rpc + serviceHelper.ensureString(rpcparameters));
    } else if (useCache) {
      data = cache.get(rpc + serviceHelper.ensureString(rpcparameters));
    }

    if (!data) {
      const tip = cacheGroups.version(CHAIN_TIP_CACHE_GROUP);
      data = await callFluxd((client) => client.run(rpc, { params: rpcparameters }));
      if (useCache && rpc === 'getBlock') {
        blockCache.set(rpc + serviceHelper.ensureString(rpcparameters), data);
      } else if (useCache && rpc === 'getRawTransaction') {
        rawTxCache.set(rpc + serviceHelper.ensureString(rpcparameters), data);
      } else if (useCache && tip === cacheGroups.version(CHAIN_TIP_CACHE_GROUP)) {
        cache.set(rpc + serviceHelper.ensureString(rpcparameters), data);
      }
    }
    response = messageHelper.createDataMessage(data);
  } catch (error) {
    response = messageHelper.createErrorMessage(error.message, error.name, error.code);
  } finally {
    lock.disable();
  }
  return response;
}

/**
 * Execute a batch of RPC calls directly, bypassing cache and semaphore lock.
 * @param {Array<{method: string, params: Array}>} calls Array of RPC call specifications.
 * @returns {object} Message containing array of {id, result, error} objects.
 */
async function executeBatchCall(calls) {
  try {
    if (!fluxdClient) await buildFluxdClient();
    const data = await callFluxd((client) => client.runBatch(calls));
    return messageHelper.createDataMessage(data);
  } catch (error) {
    return messageHelper.createErrorMessage(error.message, error.name, error.code);
  }
}

/**
 * Sets standard cache data.
 * Created for testing purposes.
 *
 * @param {object} key
 * @param {object} value
 */
function setStandardCache(key, value) {
  cache.set(key, value);
}

/**
 * Gets standard cache data.
 * Created for testing purposes.
 *
 * @param {object} key
 *
 * @returns {object} cached data
 */
function getStandardCache(key) {
  return cache.get(key);
}

/**
 * Sets rawTx cache data.
 * Created for testing purposes.
 *
 * @param {object} key
 * @param {object} value
 */
function setRawTxCache(key, value) {
  rawTxCache.set(key, value);
}

/**
 * Gets rawTxCache data.
 * Created for testing purposes.
 *
 * @param {object} key
 *
 * @returns {object} cached data
 */
function getRawTxCacheCache(key) {
  return rawTxCache.get(key);
}

/**
 * Sets block cache data.
 * Created for testing purposes.
 *
 * @param {object} key
 * @param {object} value
 */
function setBlockCache(key, value) {
  blockCache.set(key, value);
}

/**
 * Gets blockCache data.
 * Created for testing purposes.
 *
 * @param {object} key
 *
 * @returns {object} cached data
 */
function getBlockCache(key) {
  return blockCache.get(key);
}

/**
 * To get a value for a specified key from the configuration file.
 *
 * `zmqpub<type>` is the address fluxd reports publishing that type on, where
 * fluxd has reported its notifications.
 * @param {string} parameter Config key.
 * @returns {string} Config value.
 */
function getConfigValue(parameter) {
  if (!fluxdConfig) return undefined;

  if (fluxdZmq && parameter.startsWith('zmqpub')) return fluxdZmq[parameter.slice('zmq'.length)];
  return fluxdConfig.get(parameter);
}

/**
 * Whether fluxd keeps the insight explorer's indexes (address, spent, timestamp).
 * @returns {boolean|null} What fluxd reports of its indexes, or flux.conf's
 *   insightexplorer where fluxd has reported none. Null while neither is known.
 */
function insightIndexes() {
  if (fluxdIndexes) return Boolean(fluxdIndexes.addressindex);
  if (!fluxdConfig) return null;
  const value = fluxdConfig.get('insightexplorer');
  if (value === undefined) return null;
  return value === 1 || value === '1';
}

fluxEventBus.snapshot('fluxd', () => ({
  reportsIndexes: fluxdIndexes !== null,
  reportsZmq: fluxdZmq !== null,
  waitingFor: fluxdWaitingFor,
  insightIndexes: insightIndexes(),
}));

/**
 * To set a value for a specified key from the configuration file.
 * @param {string} parameter Config key.
 * @param {string} value Config key value.
 * @param {{replace?: boolean}} options
 * @returns {<void>}
 */
function setConfigValue(parameter, value, options = {}) {
  if (!fluxdConfig) return;

  const replace = options.replace || false;

  fluxdConfig.set(parameter, value, replace);
}

/**
 * Removes a key from the configuration file's contents held in memory.
 * @param {string} parameter Config key.
 * @returns {void}
 */
function deleteConfigValue(parameter) {
  fluxdConfig?.delete(parameter);
}

/**
 * The DaemonConfig object
 * @returns {daemonConfig.DaemonConfig}
 */
function getFluxdConfig() {
  return fluxdConfig;
}

/**
 * The fluxd config file path
 * @returns {string}
 */
function getFluxdConfigPath() {
  return fluxdConfig.absConfigPath;
}

/**
 * The fluxd config directory
 * @returns {string}
 */
function getFluxdDir() {
  if (!fluxdConfig) return undefined;

  return fluxdConfig.configDir;
}

/**
 * fluxd's data directory: FLUXD_PATH, which the node image sets, otherwise ~/.flux.
 * @returns {string}
 */
function fluxdDataDir() {
  return process.env.FLUXD_PATH || path.join(os.homedir(), '.flux');
}

/**
 * The fluxd daemon rpc client
 * @returns {daemonrpc.Client}
 */
function getFluxdClient() {
  return fluxdClient;
}

/**
 *  writes a flux config to the fluxd config directory
 * @param {string?} fileName The name of the config file to write. If empty, this
 * defaults to flux.conf
 * @returns {Promise<Boolean>}
 */
async function writeFluxdConfig(fileName = null) {
  await fluxdConfig.write({ fileName });
}

/**
 *
 * @param {string} fileName The name of the backup file to write (in the fluxd conf dir)
 * @returns {Promise<boolean>}
 */
async function createBackupFluxdConfig(fileName) {
  if (!fileName) return false;
  return fluxdConfig.createBackupConfig(fileName);
}

/**
 * Testing
 */
function setFluxdClient(testClient) {
  fluxdClient = testClient;
}

module.exports = {
  CHAIN_TIP_CACHE_GROUP,
  chainTipMoved,
  buildFluxdClient,
  createBackupFluxdConfig,
  deleteConfigValue,
  executeCall,
  executeBatchCall,
  fluxdDataDir,
  followFluxd,
  FLUXD_RPC_PORT_UNPUBLISHED,
  getConfigValue,
  getFluxdClient,
  getFluxdConfig,
  getFluxdConfigPath,
  getFluxdDir,
  insightIndexes,
  readDaemonConfig,
  ensureConfigLoaded,
  setConfigValue,
  socketsShut,
  waitForFluxd,
  writeFluxdConfig,

  // exports for testing purposes
  getBlockCache,
  getRawTxCacheCache,
  getStandardCache,
  setBlockCache,
  setFluxdClient,
  setRawTxCache,
  setStandardCache,
};
