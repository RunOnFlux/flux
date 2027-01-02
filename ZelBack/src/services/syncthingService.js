const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');

const axios = require('axios');
const config = require('config');
const { XMLParser } = require('fast-xml-parser');

const { AsyncLock } = require('./utils/asyncLock');
const { FluxController } = require('./utils/fluxController');
const fluxEventBus = require('./utils/fluxEventBus');
const { appsFolderPath } = require('./utils/appConstants');
const {
  passwdTable, groupTable, tablesSha256, TABLES_SHA256,
} = require('./utils/numericIdTables');
const volumeService = require('./utils/volumeService');
const publicPorts = require('./utils/publicPorts');
const { socketPath } = require('./utils/apiSocket');
const log = require('../lib/log');
const messageHelper = require('./messageHelper');
const serviceHelper = require('./serviceHelper');
const verificationHelper = require('./verificationHelper');
const generalService = require('./generalService');
const { Privilege, authOf } = require('./utils/privileges');
const { queryString } = require('./utils/queryString');

const syncthingURL = `http://${config.syncthing.ip}:${config.syncthing.port}`;

// Sent rather than inherited, so the page size a caller totals against is the one
// it asked for. syncthing's own default is this value; a default is not a contract.
const LOCAL_CHANGED_PAGE_SIZE = 65536;

// The most pages one folder is read across in a single pass - a bound of our own,
// because the entry count belongs to the app that writes the files and these requests
// are paid again every monitor pass.
//
// Sixteen pages is 1,048,576 entries, sixteen times the largest folder the network
// carries: across 456 syncthing folders the biggest holds 63,999 entries, the 99th
// percentile 40,771. So no app that resembles one reaches the bound, and one that
// does is reported truncated rather than walked for as long as it takes.
const LOCAL_CHANGED_MAX_PAGES = 16;

const isArcane = Boolean(process.env.FLUXOS_PATH);

// Whether this process is the one that installs, spawns and owns the syncthing
// daemon - the question the repair path, the ownership fix and the binary wait
// are really asking. "Is this Arcane" was only ever a proxy for it, and reading
// either environment variable alone gets a case wrong.
//
// Two conditions, because they are two different facts:
//   - Arcane ships syncthing and supervises it itself, so FluxOS stands back.
//   - A syncthing that is not on this host cannot be stopped, reinstalled or
//     chowned by this process whatever the node type. Today's code would try.
//
// config.syncthing.ip defaults to 127.0.0.1, so an ordinary legacy node
// supervises exactly as before and an ordinary Arcane node does not.
const SYNCTHING_LOCAL_ADDRESSES = ['127.0.0.1', 'localhost', '::1'];

/**
 * Whether this process owns the syncthing daemon, given where syncthing is and
 * whether this is Arcane. A pure function of the two facts so the rule can be
 * exercised - the module-level answer below is fixed at load and a test cannot
 * reach the other branches through it.
 * @param {string} syncthingIp config.syncthing.ip
 * @param {boolean} arcane
 * @returns {boolean}
 */
function supervisesSyncthing(syncthingIp, arcane) {
  return SYNCTHING_LOCAL_ADDRESSES.includes(syncthingIp) && !arcane;
}

const fluxosSupervisesSyncthing = supervisesSyncthing(config.syncthing.ip, isArcane);

/**
 * If the binary is executable
 */
let syncthingBinaryPresent = false;

/**
 * Whether the sentinel has already taken syncthing on.
 */
let sentinelStarted = false;

/**
 * Whether the syncthing running now has been announced as resolving owners by
 * number. Stopping syncthing clears it, so each new process is announced.
 */
let ownersByNumberAnnounced = false;

/**
 * What syncthing's listener for its peers was first known to be, null until it is
 * known, and who is told when it is.
 */
let listenerState = null;
const listenerStateEvents = new EventEmitter();

/**
 * Whether this process has checked the numeric id tables on disk. Only FluxOS
 * writes them, so they are checked once on the sentinel's first pass and again
 * before every launch of syncthing.
 */
let numericIdTablesChecked = false;

/**
 * What this node knows about syncthing, which is three answers and not two:
 * UNMEASURED is the absence of a verdict, not a soft one.
 */
const SYNCTHING_HEALTH = Object.freeze({
  OK: 'ok',
  UNHEALTHY: 'unhealthy',
  UNMEASURED: 'unmeasured',
});

/**
 * When the sentinel took responsibility for measuring syncthing, and when a
 * probe last found it up and configured. Health is DERIVED from these rather
 * than stored as a verdict, and only success is ever recorded.
 *
 * A stored boolean has to be lowered by somebody, so every path that fails to
 * reach the lowering line reports health it has no evidence for: a throw out of
 * the repair path, a sentinel that never starts because the binary is missing, a
 * probe that throws rather than returning, or the sentinel dying outright. None
 * of those can be fixed by patching the lowering line, because the fault is in a
 * default that asserts health with nothing behind it. Staleness cannot be
 * skipped - no fresh success IS the failure, whatever the reason.
 *
 * It also absorbs the blip tolerance. A window is what a consecutive-failure
 * counter was approximating, and it is right even on the passes that never ran.
 *
 * Staleness only means something once somebody is measuring, which is why there
 * are two stamps and not one. Before the sentinel starts there is no reading to
 * be stale, and inventing one gets it wrong in whichever direction it is
 * invented: a healthy default asserts a probe that never ran, and an unhealthy
 * one blames syncthing for a check this node has not made. So that state says
 * so, and the webserver can answer for the node while it holds.
 */
let measurementStartedAt = null;
let lastHealthyProbeAt = null;
/**
 * The health this node last said out loud, so a change is reported when it
 * HAPPENS rather than on every pass that finds the same thing - the same
 * bookkeeping idService keeps for the fitness verdict.
 */
let lastReportedHealth = SYNCTHING_HEALTH.UNMEASURED;

/**
 * Milliseconds on the monotonic clock. Both stamps are elapsed-time decisions
 * and nothing reads them outside this process, so wall time buys nothing and
 * costs the one case this window exists for: a node boots, ntp steps the clock,
 * and a window measured on Date.now() either expires on the spot or never.
 * @returns {number}
 */
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}
const SYNCTHING_HEALTH_WINDOW_MS = config.syncthing.healthWindowMs;
const SYNCTHING_SENTINEL_INTERVAL_MS = config.syncthing.sentinelIntervalMs;
// The device id is the SHA-256 of syncthing's cert (protocol.NewDeviceID); it is
// fixed for the life of the install, so it is read once and served from here.
// Cleared when syncthing is stopped, the only point a new cert could appear.
let cachedDeviceId = null;

const parserOptions = {
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  allowBooleanAttributes: true,
};
const parser = new XMLParser(parserOptions);

const goodSyncthingChars = /^[a-zA-Z0-9-_]+$/;

/**
 * Syncthing controller
 */
const asyncLock = new AsyncLock();
const stc = new FluxController();

/**
 *
 * Temporary function until Arcane is deployed
 * @param {string} configFile  The syncthing config file
 * @returns {Promise<boolean>}
 */
async function changeSyncthingOwnership(configFile) {
  const user = os.userInfo().username;
  const owner = `${user}:${user}`;

  // As syncthing is running as root, we need to change owenership to running user
  // eslint-disable-next-line no-use-before-define
  const dirs = syncthingOwnedDirs();

  // eslint-disable-next-line no-restricted-syntax
  for (const dir of dirs) {
    // eslint-disable-next-line no-await-in-loop
    const { error } = await serviceHelper.runCommand('chown', {
      runAsRoot: true,
      logError: false,
      params: [owner, dir],
    });

    if (error) return false;
  }

  const { error: chmodError } = await serviceHelper.runCommand('chmod', {
    runAsRoot: true,
    logError: false,
    params: ['644', configFile],
  });

  if (chmodError) return false;

  return true;
}

/**
 * Whether this process owns the syncthing daemon on this node. The rule above,
 * answered for this process - exported so nothing else has to re-derive it from
 * the node type and get a different answer.
 * @returns {boolean}
 */
function ownsSyncthing() {
  return fluxosSupervisesSyncthing;
}

/**
 * Where syncthing's configuration and identity live. SYNCTHING_PATH relocates
 * it, so everything that creates, chowns, spawns into or reads that directory
 * has to resolve it the same way. Resolved in one place because they did not:
 * the repair path built ~/.config/syncthing directly while the config read
 * honoured the variable, so an operator who set it had FluxOS start a daemon in
 * one directory and read another's config.xml - and the api key it
 * authenticates every syncthing call with comes out of that file.
 * @returns {string}
 */
function syncthingHomeDir() {
  return process.env.SYNCTHING_PATH || path.join(os.homedir(), '.config', 'syncthing');
}

/**
 * The directories the FluxOS user has to own, since syncthing runs as root and
 * writes its config.xml there. The home always, and ~/.config above it only
 * while the home is still inside it: the parent is chowned so the user can
 * create the directory in the first place, and following the home wherever an
 * operator relocates it would hand the user something like /var/lib.
 * @returns {string[]}
 */
function syncthingOwnedDirs() {
  const syncthingDir = syncthingHomeDir();
  const configDir = path.join(os.homedir(), '.config');

  return path.dirname(syncthingDir) === configDir ? [configDir, syncthingDir] : [syncthingDir];
}

/**
 * To get syncthing config xml file
 * @returns {Promise<(string | null)>} config file (XML).
 */
async function getConfigFile() {
  const configFile = path.join(syncthingHomeDir(), 'config.xml');

  if (fluxosSupervisesSyncthing) {
    const ownershipChanged = await changeSyncthingOwnership(configFile);
    if (!ownershipChanged) return null;
  }

  let result = null;
  // this should never reject as chown would error first but just in case
  result = await fs.readFile(configFile, 'utf8').catch((error) => {
    log.error(error);
    return null;
  });

  return result;
}

/**
 * To get syncthing Api key
 * @returns {Promise<string|null>} Api key
 */
async function getSyncthingApiKey() {
  const fileRead = await getConfigFile();
  if (!fileRead) return null;

  let jsonConfig = null;
  try {
    jsonConfig = parser.parse(fileRead);
  } catch (error) {
    log.error(error);
    return null;
  }

  const apiKey = jsonConfig.configuration?.gui?.apikey || null;
  return apiKey;
}

/**
 * A simple 15 minute cache for the axios instance.
 */
const axiosCache = {
  syncthingApiKey: null,
  axiosInstance: null,
  lastUpdate: 0,

  async instance() {
    return this.axiosInstance && this.lastUpdate + (15 * 60 * 1000) > Date.now() ? this.axiosInstance : this.createInstance();
  },

  /**
   *
   * @returns {Promise<function | null>}
   */
  async createInstance() {
    this.syncthingApiKey = await getSyncthingApiKey();

    if (!this.syncthingApiKey) return null;

    log.info('Creating a new Axios instance for the Flux Syncthing Service');

    this.axiosInstance = axios.create({
      baseURL: syncthingURL,
      timeout: 5000,
      headers: {
        'X-API-Key': this.syncthingApiKey,
      },
      signal: stc.signal,
    });

    this.lastUpdate = Date.now();
    return this.axiosInstance;
  },

  /**
   * @return {void}
   */
  reset() {
    this.axiosInstance = null;
    this.syncthingApiKey = null;
    this.lastUpdate = 0;
  },
};

/**
 * @returns {object} The axios Cache
 */
function getAxiosCache() {
  return axiosCache;
}

/**
 *
 * @returns {FluxController} The syncthing Controller
 */
function syncthingController() {
  return stc;
}

/**
 * To perform http request
 * @param {string} method Method.
 * @param {string} urlpath URL to be called.
 * @param {object} data Request data.
 * @returns {object} Message.
 */
// eslint-disable-next-line default-param-last
async function performRequest(method = 'get', urlpath = '', data, config) {
  // now we cache the axios instance for 15 minutes. Means we don't have to create a new instance
  // on every call. It also means that if the syncthing api key changes, it will refetch it
  // after 15 minutes
  const instance = await axiosCache.instance();
  if (!instance) {
    return messageHelper.createErrorMessage('Unable to read syncthing apikey');
  }

  try {
    // axios bodyless methods take the request config as their second argument
    const response = ['post', 'put', 'patch'].includes(method)
      ? await instance[method](urlpath, data, config)
      : await instance[method](urlpath, config ?? data);

    const successResponse = messageHelper.createDataMessage(response.data);
    return successResponse;
  } catch (error) {
    const errorResponse = messageHelper.createErrorMessage(error.message, error.name, error.code);
    // The axios code is a category - ERR_BAD_REQUEST spans every 4xx - so the
    // HTTP status rides along as itself: a caller telling "no such folder"
    // (404) from a denial (403) needs the number, and the message's wording
    // belongs to axios, not to us. Null when no HTTP answer arrived at all.
    errorResponse.data.httpStatus = error.response?.status ?? null;
    return errorResponse;
  }
}

/**
 * The failure of a syncthing request, as an exception rather than an envelope.
 *
 * Carries the HTTP status because absence and refusal are different answers and
 * only the number separates them: a folder syncthing does not know answers 404,
 * a stale api key answers 403, and axios reports both as ERR_BAD_REQUEST. A
 * caller that acts on absence reads `httpStatus`; one that does not ignores it.
 */
class SyncthingError extends Error {
  constructor(message, { name, code, httpStatus } = {}) {
    super(message || 'syncthing request failed');
    // axios's own name and code, so the envelope the Api half rebuilds is the
    // one these endpoints have always answered
    this.name = name || 'SyncthingError';
    this.code = code;
    this.httpStatus = httpStatus ?? null;
  }
}

/**
 * A syncthing request: its data, or a throw.
 *
 * performRequest answers in band because that is the shape the wire needs, and
 * a route serialises it unchanged. Nothing above this line wants the envelope
 * or its vocabulary, so this is the seam - internal callers speak data and
 * exceptions, and the Api half puts the envelope back on.
 * @param {string} method HTTP method.
 * @param {string} urlpath Syncthing REST path.
 * @param {object} [data] Request body.
 * @param {object} [config] Axios config.
 * @returns {Promise<*>} The response data.
 */
async function request(method, urlpath, data, config) {
  const response = await performRequest(method, urlpath, data, config);
  if (response.status === 'success') return response.data;
  const details = response.data || {};
  throw new SyncthingError(details.message, {
    name: details.name,
    code: details.code,
    httpStatus: details.httpStatus,
  });
}

/**
 * To get meta
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message.
 */
async function getMeta() {
  // "var metadata = {\"deviceID\":\"K6VOO4G-5RLTF3B-JTUFMHH-JWITKGM-63DTTMT-I6BMON6-7E3LVFW-V5WAIAO\"};\n"
  return request('get', '/meta.js');
}

/**
 * Syncthing's own health check. The one syncthing endpoint that needs no api key.
 * @returns {Promise<object>} System health, {"status": "OK"}.
 */
async function getHealth() {
  return request('get', '/rest/noauth/health');
}

// === STATISTICS ENDPOINTS ===

// === SYSTEM ENDPOINTS ===

/**
 * Pause a device, or every device when none is named. A paused device holds no
 * connection, so every folder shared with it stops moving data until it resumes.
 * @param {string} [device] Device ID.
 * @returns {Promise<*>} Syncthing's answer.
 */
async function systemPause(device) {
  let apiPath = '/rest/system/pause';
  if (device) {
    apiPath += `?device=${device}`;
  }
  return request('post', apiPath);
}

/**
 * Returns a {"ping": "pong"} object.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message
 */
async function systemPing() {
  return request('get', '/rest/system/ping'); // can also be 'post', same
}

/**
 * Restart the syncthing process. Every folder's transfers stop and start again,
 * which is why the folder-level nudge exists for the cases that only need one
 * folder's index re-exchanged.
 * @returns {Promise<*>} Syncthing's answer.
 */
async function systemRestart() {
  log.info('Restarting Syncthing...');
  const data = await request('post', '/rest/system/restart');
  log.info('Syncthing restarted');
  return data;
}

/**
 * Resume a device, or every device when none is named.
 * @param {string} [device] Device ID.
 * @returns {Promise<*>} Syncthing's answer.
 */
async function systemResume(device) {
  let apiPath = '/rest/system/resume';
  if (device) {
    apiPath += `?device=${device}`;
  }
  return request('post', apiPath);
}

/**
 * The running syncthing's version.
 * @returns {Promise<object>} Version information.
 */
async function systemVersion() {
  return request('get', '/rest/system/version');
}

// === CONFIG ENDPOINTS ===

/**
 * The entire syncthing configuration - every folder and every device.
 * @returns {Promise<object>} The configuration.
 */
async function getConfig() {
  return request('get', '/rest/config');
}

/**
 * The configured folders, or the one folder with the given id.
 * @param {string} [id] Folder ID. Omitted, every folder.
 * @returns {Promise<Array|object>} The folder configuration.
 */
async function getConfigFolders(id) {
  let apiPath = '/rest/config/folders';
  if (id) {
    if (!goodSyncthingChars.test(id)) {
      throw new Error('Invalid ID supplied');
    }
    apiPath += `/${id}`;
  }
  return request('get', apiPath);
}

/**
 * The configured devices, or the one device with the given id.
 * @param {string} [id] Device ID. Omitted, every device.
 * @returns {Promise<Array|object>} The device configuration.
 */
async function getConfigDevices(id) {
  let apiPath = '/rest/config/devices';
  if (id) {
    if (!goodSyncthingChars.test(id)) {
      throw new Error('Invalid ID supplied');
    }
    apiPath += `/${id}`;
  }
  return request('get', apiPath);
}

/**
 * Whether folder ownership can be written: the syncthing running now resolves
 * owners against the numeric id tables, so every owner travels by number. Read
 * at the moment it is asked, from the running processes. Where this process
 * does not supervise syncthing, whoever does (Arcane's unit) gives it that.
 * @returns {Promise<boolean>}
 */
async function ownersTravelByNumber() {
  if (!fluxosSupervisesSyncthing) return true;
  // eslint-disable-next-line no-use-before-define
  return (await syncthingOwnerView()) === 'numeric';
}

/**
 * Whether a folder write turns syncthing's ownership sync on for any folder.
 * @param {object|Array<object>} folderConfig One folder, or the folder list a PUT replaces.
 * @returns {boolean}
 */
function writesOwnership(folderConfig) {
  const folders = Array.isArray(folderConfig) ? folderConfig : [folderConfig];
  return folders.some((folder) => folder?.syncOwnership === true);
}

/**
 * To modify config for folders. PUT replaces the entire config, PATCH replaces only the given child objects and DELETE removes the folder
 *
 * A write that turns ownership sync on is refused until ownersTravelByNumber():
 * a syncthing that resolves the host's names would send them, and a peer gives
 * the file whatever id that name has on its own host.
 * @param {string} method Request method.
 * @param {string} newConfig new config to be replaced.
 * @param {string} id folder ID.
 * @returns {object} Message
 */
async function adjustConfigFolders(method, newConfig, id) {
  let apiPath = '/rest/config/folders';
  if (id) {
    if (!goodSyncthingChars.test(id)) {
      const response = messageHelper.createErrorMessage('Invalid ID supplied');
      return response;
    }
    apiPath += `/${id}`;
  }
  if (writesOwnership(newConfig) && !(await ownersTravelByNumber())) {
    fluxEventBus.count('syncthing:ownershipWriteRefused');
    return messageHelper.createErrorMessage('Folder ownership is not written until syncthing resolves owners against the numeric id tables');
  }
  const response = await performRequest(method, apiPath, newConfig);
  return response;
}

/**
 * To modify config for devices. PUT replaces the entire config, PATCH replaces only the given child objects and DELETE removes the device
 * @param {string} method Request method.
 * @param {string} newConfig new config.
 * @param {string} id device ID.
 * @returns {object} Message
 */
async function adjustConfigDevices(method, newConfig, id) {
  let apiPath = '/rest/config/devices';
  if (id) {
    if (!goodSyncthingChars.test(id)) {
      const response = messageHelper.createErrorMessage('Invalid ID supplied');
      return response;
    }
    apiPath += `/${id}`;
  }
  const response = await performRequest(method, apiPath, newConfig);
  return response;
}

/**
 * Returns a template folder configuration object with all default values, which only needs a unique ID to be applied
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message
 */
async function getConfigDefaultsFolder() {
  return request('get', '/rest/config/defaults/folder');
}

/**
 * To modify config for defult values for folders, PUT replaces the default config (omitted values are reset to the hard-coded defaults), PATCH replaces only the given child objects.
 * @param {string} method Request method.
 * @param {object} newConfig new config.
 * @returns {object} Message
 */
async function adjustConfigDefaultsFolder(method, newConfig) {
  log.info('Patching Syncthing defaults for folder configuration...');
  const response = await performRequest(method, '/rest/config/defaults/folder', newConfig);
  log.info('Syncthing defaults for folder configuration patched...');
  return response;
}

/**
 * Returns the options object
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message
 */
async function getConfigOptions() {
  return request('get', '/rest/config/options');
}

/**
 * To modify options object, PUT replaces the entire object and PATCH replaces only the given child objects.
 * @param {string} method Request.
 * @param {object} newConfig Response.
 * @returns {object} Message
 */
async function adjustConfigOptions(method, newConfig) {
  log.info('Patching Syncthing configuration...');
  const response = await performRequest(method, '/rest/config/options', newConfig);
  log.info('Syncthing configuration patched...');
  return response;
}

// === CLUSTER ENDPOINTS ===

// === FOLDER ENDPOINTS ===

/**
 * Returns the list of errors encountered during scanning or pulling. Takes one mandatory parameter {folderid}
 * @param {string} folderid FolderId.
 * @returns {object} returns the output of syncthing reponse of /rest/folder/errors
 */
async function getFolderIdErrors(folderid) {
  let apiPath = '/rest/folder/errors';
  if (folderid) {
    apiPath += `?folder=${folderid}`;
  } else {
    throw new Error('folder parameter is mandatory');
  }
  return performRequest('get', apiPath);
}

// === DATABASE ENDPOINTS ===

/**
 * How complete a folder is, optionally as one device sees it.
 *
 * `remoteState` is only set when a device is named, and it is the connectivity
 * discriminator a caller needs: completion is computed from the last known
 * index, so an offline peer still reports 100.
 * @param {object} [selector] Selector.
 * @param {string} [selector.folder] Folder ID.
 * @param {string} [selector.device] Device ID.
 * @returns {Promise<object>} Completion percentage and byte/item counts.
 */
async function getDbCompletion({ folder, device } = {}) {
  let apiPath = '/rest/db/completion';
  const query = queryString({ folder, device });
  if (query) apiPath += `?${query}`;
  return request('get', apiPath);
}

/**
 * Read a folder's ignore patterns, for internal callers. Returns the standard
 * message shape - { status, data: { ignore, expanded } } on success - and never
 * throws, so the caller checks status rather than catching.
 * @param {string} folderId syncthing folder id
 * @returns {Promise<object>} message
 */
async function getFolderIgnores(folderId) {
  return performRequest('get', `/rest/db/ignores?folder=${encodeURIComponent(folderId)}`);
}

/**
 * Set a folder's ignore patterns, for internal callers. Syncthing owns and
 * writes .stignore itself (atomically, and it never replicates it), so this is
 * how FluxOS sets the ignores rather than writing the file. REPLACES the whole
 * set - pass the complete desired list. Returns the standard message shape and
 * never throws.
 * @param {string} folderId syncthing folder id
 * @param {Array<string>} lines the full ignore pattern list
 * @returns {Promise<object>} message
 */
async function setFolderIgnores(folderId, lines) {
  return performRequest('post', `/rest/db/ignores?folder=${encodeURIComponent(folderId)}`, { ignore: lines });
}

/**
 * A folder's current status.
 *
 * Throws with `httpStatus` 404 when syncthing holds no such folder, which is an
 * answer rather than a failure - the caller that acts on absence reads it.
 * @param {string} folder Folder ID.
 * @returns {Promise<object>} The folder status.
 */
async function getDbStatus(folder) {
  if (!folder) {
    throw new Error('folder parameter is mandatory');
  }
  return request('get', `/rest/db/status?folder=${folder}`);
}

// What syncthing adds to a folder's byte counts for each entry that is not a file.
// Its counts sum a stored size per entry, and that size depends on the release:
// v1 gives every directory and symlink 128; v2.0.0 to v2.1.1 store every directory
// as 128 and a symlink as 0; from v2.1.2 every non-file entry is stored as 0, and
// a directory received from an older peer is zeroed on the way in. Each node's
// counts come from its own daemon, so its own release decides.
const SYNTHETIC_ENTRY_BYTES = 128;

/**
 * How many bytes a syncthing release counts for each directory and each symlink -
 * see SYNTHETIC_ENTRY_BYTES.
 * @param {string} version syncthing's version string, e.g. v2.0.15
 * @returns {{directory: number, symlink: number}}
 * @throws When the version cannot be parsed.
 */
function nonFileEntryBytesForVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(typeof version === 'string' ? version : '');
  if (!match) throw new Error(`syncthing reported a version that cannot be read: ${JSON.stringify(version)}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major < 2) return { directory: SYNTHETIC_ENTRY_BYTES, symlink: SYNTHETIC_ENTRY_BYTES };
  if (major === 2 && (minor === 0 || (minor === 1 && patch < 2))) return { directory: SYNTHETIC_ENTRY_BYTES, symlink: 0 };
  return { directory: 0, symlink: 0 };
}

/**
 * Whether a release hears a device's whole index again once the device has left a
 * folder and come back. Before v2.1.2 a daemon drops the device's records and keeps the
 * sequence it had reached, so the device goes on sending deltas and the records never
 * return.
 * @param {string} version syncthing's version string, e.g. v2.0.15
 * @returns {boolean}
 * @throws When the version cannot be parsed.
 */
function refetchesDroppedDevicesForVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(typeof version === 'string' ? version : '');
  if (!match) throw new Error(`syncthing reported a version that cannot be read: ${JSON.stringify(version)}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 2)));
}

/**
 * Whether this node's syncthing hears a device's whole index again after the device left
 * a folder. Read from the running daemon on every call: a release can go back as well as
 * forward across a restart.
 * @returns {Promise<boolean>}
 */
async function refetchesDroppedDevices() {
  return refetchesDroppedDevicesForVersion((await systemVersion())?.version);
}

/**
 * How many bytes this node's syncthing counts for each directory and each symlink.
 *
 * Read from the running daemon on every call, never remembered: the release can
 * change across a restart, and an old answer about a newer daemon would take
 * bytes off counts that never carried them.
 * @returns {Promise<{directory: number, symlink: number}>}
 * @throws When the version cannot be read or parsed, which leaves the counts
 *   unreadable, as a status read that failed does.
 */
async function nonFileEntryBytes() {
  const { version } = await systemVersion();
  return nonFileEntryBytesForVersion(version);
}

// Bytes less the synthetic size of the directories and symlinks counted in them.
function fileBytesOf(bytes, directories, symlinks, entry) {
  return Math.max(0, (bytes || 0) - entry.directory * (directories || 0) - entry.symlink * (symlinks || 0));
}

/**
 * db/status with what its indexes hold in FILES: globalFileBytes, needFileBytes,
 * inSyncFileBytes and localFileBytes. See getDbStatusInFileBytes.
 * @param {object} status db/status.
 * @param {{directory: number, symlink: number}} entry from nonFileEntryBytes
 * @returns {object}
 */
function statusInFileBytes(status, entry) {
  const inSync = (global, need) => Math.max(0, (global || 0) - (need || 0));
  return {
    ...status,
    globalFileBytes: fileBytesOf(status.globalBytes, status.globalDirectories, status.globalSymlinks, entry),
    needFileBytes: Number.isFinite(status.needBytes)
      ? fileBytesOf(status.needBytes, status.needDirectories, status.needSymlinks, entry)
      : null,
    inSyncFileBytes: fileBytesOf(
      status.inSyncBytes,
      inSync(status.globalDirectories, status.needDirectories),
      inSync(status.globalSymlinks, status.needSymlinks),
      entry,
    ),
    localFileBytes: Number.isFinite(status.localBytes)
      ? fileBytesOf(status.localBytes, status.localDirectories, status.localSymlinks, entry)
      : null,
  };
}

/**
 * A folder's status, with what its indexes hold in FILES.
 *
 * syncthing's globalBytes, needBytes and inSyncBytes include a synthetic size for
 * directories and symlinks on releases before v2.1.2 (see SYNTHETIC_ENTRY_BYTES), so
 * a folder of empty directories reads as holding data. globalFileBytes,
 * needFileBytes, inSyncFileBytes and localFileBytes take that size off, by entry
 * count, and are the figures to decide from; the raw ones are syncthing's own, for
 * display. The global figures are the cluster's, counted over every holder's entries;
 * localFileBytes is what this node's own index holds, under its own ignore lines,
 * and is null when syncthing gave no local figure.
 *
 * The status is read before the version: a restart between the two can only pair
 * an older daemon's counts with a newer daemon's version, which takes nothing off.
 * @param {string} folder Folder ID.
 * @returns {Promise<object>} db/status, plus globalFileBytes, needFileBytes, inSyncFileBytes and localFileBytes.
 * @throws What getDbStatus throws, and when the version cannot be read.
 */
async function getDbStatusInFileBytes(folder) {
  const status = await getDbStatus(folder);
  return statusInFileBytes(status, await nonFileEntryBytes());
}

/**
 * The files a receive-only folder holds that the cluster's index does not.
 *
 * db/status counts them (receiveOnlyChangedFiles) but will not say WHAT they are, and
 * a count cannot tell a customer's world from the scaffolding FluxOS puts on every
 * volume - the zero-length file an f: mount needs so docker does not create a
 * directory in its place, and the directories m:/ml: mounts ask for. This returns the
 * entries themselves, each with its name, size and modification time, so the caller
 * can answer both "is any of this the owner's" and "how recently was it written"
 * without walking the volume.
 *
 * Only ever populated for a receiveonly or receiveencrypted folder; syncthing reports
 * nothing here for a sendreceive one whatever is on disk (folder_summary.go).
 *
 * PAGED, and the caller must read to the end of it. A page carries at most `perpage`
 * entries, so a caller that totals one page totals a PREFIX of the folder on anything
 * larger - and two nodes summing different prefixes of their own folders compare
 * numbers that no longer order by how much each holds.
 *
 * @param {string} folder Folder ID.
 * @param {number} [page] 1-based page number.
 * @param {number} [perpage] entries per page; syncthing's own default is 65536.
 * @returns {Promise<object>} { files: [{ name, size, modified, deleted, type }], page, perpage }
 */
async function getDbLocalChanged(folder, page = 1, perpage = LOCAL_CHANGED_PAGE_SIZE) {
  if (!folder) {
    throw new Error('folder parameter is mandatory');
  }
  return request('get', `/rest/db/localchanged?folder=${folder}&page=${page}&perpage=${perpage}`);
}

/**
 * What this node holds as a folder's latest and a device's index does not.
 * @param {string} folder Folder ID.
 * @param {string} device Device ID.
 * @param {number} [page]
 * @param {number} [perpage]
 * @returns {Promise<object>} syncthing's `progress`, `queued` and `rest` lists, or `files`
 */
async function getDbRemoteNeed(folder, device, page = 1, perpage = LOCAL_CHANGED_PAGE_SIZE) {
  return request('get', `/rest/db/remoteneed?${queryString({
    folder, device, page, perpage,
  })}`);
}

/**
 * One item of a folder: this node's record of it (`local`), the cluster's version
 * (`global`), and the connected devices that hold that version (`availability`).
 * @param {string} folder Folder ID.
 * @param {string} file The item's path within the folder.
 * @returns {Promise<{local: object, global: object, availability: Array<object>}>}
 */
async function getDbFile(folder, file) {
  return request('get', `/rest/db/file?${queryString({ folder, file })}`);
}

/**
 * A folder's local changes, handed to a caller one page at a time.
 *
 * The paging is syncthing's, so it is answered here rather than by each caller: a
 * caller that reads one page reads a PREFIX of any folder larger than it, and two
 * nodes each totalling their own prefix produce figures that no longer order by how
 * much each holds.
 *
 * A PAGE AT A TIME, never accumulated. How many entries exist is the app's to decide
 * - it writes the files into its own volume - so a list of them all is a list this
 * process does not get to size. A caller that folds each page costs the same whatever
 * the folder holds; one that collects them does not.
 *
 * Bounded for the same reason: these requests are paid every monitor pass, so an app
 * carrying enough files could make the pass itself the expense. A folder that reaches
 * the bound is reported truncated, and what the caller totalled is then a floor -
 * which is all the ranking needs, because a folder that large outranks a normal one
 * on any page of it.
 *
 * A short page ends it. A full page does not: the next request decides, and a folder
 * whose entry count is an exact multiple of the page size answers that one with no
 * list at all, which is the end rather than a failure. Only the FIRST page can say
 * the folder is unreadable.
 *
 * @param {string} folder Folder ID.
 * @param {Function} onBatch Receives each page's entries.
 * @returns {Promise<{read: boolean, pages: number, truncated: boolean}>} read false
 *   when the folder could not be read at all - which is not "holds nothing"
 */
async function eachDbLocalChanged(folder, onBatch) {
  for (let page = 1; ; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const answer = await getDbLocalChanged(folder, page, LOCAL_CHANGED_PAGE_SIZE);
    const batch = answer?.files;
    if (!Array.isArray(batch)) return { read: page > 1, pages: page - 1, truncated: false };
    onBatch(batch);
    if (batch.length < LOCAL_CHANGED_PAGE_SIZE) return { read: true, pages: page, truncated: false };
    if (page >= LOCAL_CHANGED_MAX_PAGES) return { read: true, pages: page, truncated: true };
  }
}

/**
 * Whether every connected peer of a folder holds everything this node has
 * announced for it. A peer that is not connected cannot be waited for.
 * @param {object} folder Folder configuration
 * @param {string} myId This node's device id
 * @param {Set<string>} connectedPeers Device ids with a live connection
 * @returns {Promise<boolean>}
 */
async function folderCompleteOnPeers(folder, myId, connectedPeers) {
  const peers = folder.devices.map((device) => device.deviceID).filter((id) => id !== myId && connectedPeers.has(id));
  if (!peers.length) return true;
  const completions = await Promise.all(peers.map((device) => getDbCompletion({ folder: folder.id, device })));
  return completions.every((completion) => completion.needBytes === 0 && completion.needItems === 0 && completion.needDeletes === 0);
}

/**
 * Syncthing's statistics per device, keyed by device id. lastSeen is when the
 * device last connected or disconnected, to the second, and "now" while it is
 * connected; a device this node has never been connected to reads 1970-01-01.
 * @returns {Promise<Object<string, {lastSeen: string, lastConnectionDurationS: number}>>}
 */
async function getDeviceStats() {
  return request('get', '/rest/stats/device');
}

/**
 * Syncthing's own status: startTime is when this syncthing process started.
 * @returns {Promise<{myID: string, startTime: string}>}
 */
async function getSystemStatus() {
  return request('get', '/rest/system/status');
}

/**
 * Scans a folder now. Syncthing answers once the scan is done, so this resolves
 * when it is, and rejects when syncthing refuses it (the folder is missing,
 * paused or restarting) or the scan outlasts the call's timeout. The watcher
 * batches changes for ten seconds, so a file written inside that window is
 * unknown to syncthing, and to every peer, until something scans it.
 *
 * Never a folder whose app volume is not mounted: a scan there finds the
 * volume's files gone and sends their deletion to every peer. Rejects with code
 * VOLUME_NOT_MOUNTED instead, and asks syncthing nothing.
 *
 * What a scan costs: every file is checked, and only new or changed ones are
 * read and hashed. Measured with syncthing 2.0.15 on a Ryzen 7 1700 node's app
 * disk, page cache dropped:
 *
 *   files      | data     | nothing changed | every file new
 *   10,000     | 40 MB    | 1.3-1.6 s       | 9.2 s
 *   100,000    | 0.41 GB  | 14-17 s         | 96 s
 *   1,000,000  | 1 GB     | 142-178 s       | 1,049 s
 *   10         | 10 GB    | 0.04 s          | 49 s
 *
 * About 0.15 ms per file checked, plus about 0.9 ms per new small file or
 * 205 MB/s of new data. A folder of a million files cannot be scanned from
 * scratch inside ten minutes.
 *
 * A caller that stops waiting does not stop the scan: syncthing runs it to the
 * end and records what it has scanned as it goes, so a later scan of the same
 * folder checks rather than reads what this one covered.
 * @param {string} folderId Folder id
 * @param {object} [options]
 * @param {number} [options.timeoutMs] How long the scan may take; the client's
 *   own timeout when omitted.
 * @returns {Promise<object>} Syncthing's reply
 */
async function scanFolder(folderId, { timeoutMs } = {}) {
  if (!(await volumeService.isPathMounted(path.join(appsFolderPath, folderId)))) {
    throw Object.assign(new Error(`${folderId} was not scanned: its volume is not mounted`), { code: 'VOLUME_NOT_MOUNTED' });
  }
  return request('post', `/rest/db/scan?folder=${encodeURIComponent(folderId)}`, undefined, timeoutMs ? { timeout: timeoutMs } : undefined);
}

/**
 * The devices this node's syncthing is connected to. Rejects when syncthing cannot say.
 * @returns {Promise<Set<string>>}
 */
async function connectedDeviceIds() {
  const { connections = {} } = await request('get', '/rest/system/connections');
  return new Set(Object.keys(connections).filter((id) => connections[id]?.connected));
}

/**
 * Announces everything this node holds in its sendreceive folders and waits for
 * the connected peers to hold it too. The scan is what makes it a drain: the
 * watcher batches changes for ten seconds, and a file written inside that window
 * is unknown to syncthing until something scans it.
 *
 * The scans spend the drain's own time, and each folder's settles on its own: a
 * folder whose scan failed or ran out of time is still waited on, for what its
 * peers hold of everything written before. From around 350,000 files even a
 * scan that finds nothing changed outlasts the shutdown budget (apiServer.js
 * SHUTDOWN_BUDGET_MS) - see scanFolder.
 * @param {number} timeoutMs How long the whole drain may take, its scans included
 * @returns {Promise<string[]>} Ids of the folders a connected peer had not completed at the deadline
 */
async function drainFoldersToPeers(timeoutMs) {
  const deadline = monotonicMs() + timeoutMs;
  const folders = (await getConfigFolders()).filter((folder) => folder.type === 'sendreceive');
  if (!folders.length) return [];
  const myId = await getDeviceId();
  const connectedPeers = await connectedDeviceIds();
  const scans = await Promise.allSettled(folders.map((folder) => scanFolder(folder.id, {
    timeoutMs: Math.max(1, deadline - monotonicMs()),
  })));
  scans.forEach((scan, i) => {
    if (scan.status === 'rejected') log.warn(`Shutdown drain: the scan of ${folders[i].id} did not finish: ${scan.reason.message}`);
  });
  let pending = folders;
  while (pending.length && monotonicMs() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    const complete = await Promise.all(pending.map((folder) => folderCompleteOnPeers(folder, myId, connectedPeers)));
    pending = pending.filter((folder, i) => !complete[i]);
    // eslint-disable-next-line no-await-in-loop
    if (pending.length) await serviceHelper.delay(500);
  }
  return pending.map((folder) => folder.id);
}

/**
 * To request revert of a receive only folder. Reverting a folder means to undo all local changes. This API call does nothing if the folder is not a receive only folder. Takes the mandatory parameter {folder}.
 * @param {string} folder Request.
 */
async function dbRevert(folder) {
  let apiPath = '/rest/db/revert';
  if (folder) {
    apiPath += `?folder=${folder}`;
  } else {
    throw new Error('folder parameter is mandatory');
  }
  return performRequest('post', apiPath);
}

// === DEBUG ===

// === EVENT ENDPOINTS ===

/**
 * Syncthing's event stream, from `since` onwards.
 *
 * The endpoint long-polls: with a `timeout` hold requested, syncthing keeps the
 * request open up to that many seconds before answering "nothing new", so the
 * client-side abort must come strictly after the server-side hold rather than
 * at the shared instance's 5s default.
 * @param {object} [options] Options.
 * @param {string} [options.events] Comma separated event types to subscribe to.
 * @param {number} [options.since] Last event id already seen.
 * @param {number} [options.limit] Maximum events to return.
 * @param {number} [options.timeout] Seconds syncthing may hold the request open.
 * @param {AbortSignal} [options.signal] Interrupts the long poll on shutdown.
 * @returns {Promise<Array>} The events.
 */
async function getEvents({
  events, since, limit, timeout, signal,
} = {}) {
  let apiPath = '/rest/events';
  const query = queryString({
    events, since, limit, timeout,
  });
  if (query) apiPath += `?${query}`;
  const holdS = Number(timeout);
  const config = {};
  if (Number.isFinite(holdS) && holdS > 0) config.timeout = (holdS + 10) * 1000;
  // axios honours config.signal
  if (signal) config.signal = signal;
  // 3rd arg is the request body (none for GET); 4th is the axios config
  return request('get', apiPath, undefined, config);
}

// === MISC SERVICES ENDPOINTS ===

// === CUSTOM ===

/**
 * Returns device id, also checks that syncthing is installed and running and we have the api key.
 * @returns {Promise<null | string>} Message
 */
/**
 * One health probe of the local syncthing: it is up and configured when the
 * meta, health and ping endpoints all answer as expected. Reads no shared state
 * and sets no flag - the caller decides what a single result means.
 * @returns {Promise<{ok: boolean, deviceId: (string|null)}>}
 */
async function probeSyncthing() {
  // Serialised so concurrent callers do not each open three requests at once.
  await asyncLock.enable();

  let meta = null;
  let healthy = null;
  let pingResponse = null;

  let deviceId = null;

  try {
    // if aborted, axios will reject immediately, without any network activity
    meta = await getMeta();
    healthy = await getHealth();
    // check that flux has proper api key
    pingResponse = await systemPing();
    // Parsed in here too: a meta body that answers but does not parse is a
    // failed probe, not an exception thrown at whoever asked.
    if (meta && pingResponse?.ping === 'pong' && healthy?.status === 'OK') {
      deviceId = JSON.parse(meta.slice(15).slice(0, -2)).deviceID || null;
    }
  } catch {
    // do nothing
  } finally {
    asyncLock.disable();
  }

  if (stc.aborted) return { ok: false, deviceId: null };

  return deviceId ? { ok: true, deviceId } : { ok: false, deviceId: null };
}

/**
 * The node's own syncthing device id. Immutable for the life of the install, so
 * it is read once and cached; peers asking for it (getDeviceIdApi) then cost a
 * lookup rather than three requests to syncthing. Does not touch the health flag
 * - advertising the id and judging syncthing's health are separate concerns.
 * @returns {Promise<string|null>} The device id, or null if syncthing has not
 *   yet answered since start.
 */
async function getDeviceId() {
  if (cachedDeviceId) return cachedDeviceId;

  const { deviceId } = await probeSyncthing();
  if (deviceId) cachedDeviceId = deviceId;
  return cachedDeviceId;
}

/**
 * Probe syncthing and record the result. The sentinel calls this on its loop so
 * health reflects a deliberate schedule rather than whatever incoming peer
 * traffic last happened to trigger.
 *
 * Only a success is written, and it writes a time, not a verdict. There is
 * deliberately no "mark it down" branch to skip - see lastHealthyProbeAt.
 * @returns {Promise<boolean>} The probe result.
 */
async function refreshSyncthingHealth() {
  const { ok, deviceId } = await probeSyncthing();

  if (ok) {
    lastHealthyProbeAt = monotonicMs();
    if (deviceId) cachedDeviceId = deviceId;
  }

  // Said on the transition only. Every pass logging a failed probe would bury
  // the moment the node actually stopped being usable.
  //
  // Against what was last REPORTED, not against a reading taken at the top of
  // this same call. A derived state changes with the clock rather than with an
  // event, so the two readings either side of one probe are the same reading
  // almost every time: the window falls due between passes, not during one, and
  // a comparison that narrow fires only if it expires inside the probe itself.
  // Remembering what was said last is what makes arrival detectable at all, and
  // it catches UNMEASURED -> UNHEALTHY too - a syncthing that never once
  // answered, which is the more serious of the two.
  const state = healthState(); // eslint-disable-line no-use-before-define
  if (state !== lastReportedHealth) {
    if (state === SYNCTHING_HEALTH.UNHEALTHY) {
      log.error(`Syncthing has not answered a health probe for ${SYNCTHING_HEALTH_WINDOW_MS / 1000}s; marking syncthing not running`);
    } else if (state === SYNCTHING_HEALTH.OK && lastReportedHealth === SYNCTHING_HEALTH.UNHEALTHY) {
      // The other end of the same edge. Only from UNHEALTHY: a first probe
      // landing after boot is the node starting up, not a recovery.
      log.info('Syncthing answered a health probe; marking syncthing running');
    }
    lastReportedHealth = state;
  }

  return ok;
}

/**
 * Returns device id, also checks that syncthing is installed and running and we have the api key.
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Message
 */
async function getDeviceIdApi(_, res) {
  const deviceId = await getDeviceId();

  if (!deviceId) {
    const errMsg = 'Syncthing is not running properly';
    return res.json(messageHelper.createErrorMessage(errMsg));
  }

  return res.json(messageHelper.createDataMessage(deviceId));
}

/**
 * What this node can say about syncthing. Derived, so anything that stops
 * probes landing - a broken repair path, a sentinel that never started, a dead
 * loop - reads as UNHEALTHY rather than as healthy, and anything that stops
 * measurement beginning reads as UNMEASURED rather than as either.
 * @returns {string} A SYNCTHING_HEALTH value.
 */
function healthState() {
  if (measurementStartedAt === null) return SYNCTHING_HEALTH.UNMEASURED;

  if (lastHealthyProbeAt !== null) {
    return monotonicMs() - lastHealthyProbeAt < SYNCTHING_HEALTH_WINDOW_MS
      ? SYNCTHING_HEALTH.OK
      : SYNCTHING_HEALTH.UNHEALTHY;
  }

  // Measuring, with nothing good yet: one window to land a first probe, and
  // after that the silence is the answer. A legacy node whose syncthing binary
  // is missing waits here for ever, so this is the arm that reports it.
  return monotonicMs() - measurementStartedAt < SYNCTHING_HEALTH_WINDOW_MS
    ? SYNCTHING_HEALTH.UNMEASURED
    : SYNCTHING_HEALTH.UNHEALTHY;
}

/**
 * FluxOS is now the thing answering for syncthing's health, so from here
 * silence is a fault rather than an absence. The sentinel calls this before its
 * binary wait, not after: a legacy node missing the executable never leaves
 * that loop, and that is a node whose syncthing is broken, not one nobody has
 * looked at yet.
 */
function noteMeasurementStarted() {
  measurementStartedAt = monotonicMs();
}

/**
 * Whether syncthing is known to be up. Unmeasured is not up - nothing should
 * scrape or depend on a daemon no probe has reached - but it is not a fault
 * either, which is why fitness asks healthState instead.
 * @returns {Boolean}
 */
function isRunning() {
  return healthState() === SYNCTHING_HEALTH.OK;
}

/**
 * Check if syncthing is installed, and if not, install it
 */
async function installSyncthingIdempotently() {
  if (stc.aborted) return;

  log.info('Checking if Syncthing is installed...');

  const { stdout: installed } = await serviceHelper.runCommand('syncthing', {
    params: ['--version'],
    logError: false,
  });

  if (installed) {
    log.info(`Syncthing already installed. Version: ${installed.split(' ')[1]} `);
    return;
  }

  log.info('Installing Syncthing...');
  const helpersPath = path.join(process.cwd(), 'helpers');
  // Git will store the executable bit, so have updated the scripts to be executable,
  // now they can just be called by themselves.
  const installScript = path.join(helpersPath, 'installSyncthing.sh');

  const { error } = await serviceHelper.runCommand(installScript);

  if (!error) {
    log.info('Syncthing installed');
  } else {
    log.error('Error installing syncthing');
  }
}

/**
 * The port syncthing listens on for its peers: two above the api port, eg 16129.
 * @returns {number}
 */
function syncthingListenPort() {
  // use env so can run this module as standalone for testing
  const apiPort = process.env.FLUX_APIPORT || publicPorts.getApiPort();
  return +apiPort + 2;
}

/**
 * What syncthing's listener for its peers on its port can be known to be: bound;
 * unable to bind, which syncthing reports as an error on that listener, or as no
 * listener there at all; or syncthing not running, which is its health verdict.
 */
const SYNCTHING_LISTENER = {
  LISTENING: 'listening',
  CANNOT_LISTEN: 'cannotListen',
  NOT_RUNNING: 'notRunning',
};

/**
 * Reads what syncthing's listener for its peers is now, from syncthing's own
 * status: null while that is not yet known.
 * @returns {Promise<string|null>} A SYNCTHING_LISTENER value, or null.
 */
async function readListenerState() {
  const status = await getSystemStatus().catch(() => null);
  if (!status) {
    // eslint-disable-next-line no-use-before-define
    return healthState() === SYNCTHING_HEALTH.UNHEALTHY ? SYNCTHING_LISTENER.NOT_RUNNING : null;
  }
  // Syncthing reports a listener without an error only once it is bound.
  const listener = status.connectionServiceStatus?.[`tcp://:${syncthingListenPort()}`];
  if (!listener || listener.error) return SYNCTHING_LISTENER.CANNOT_LISTEN;
  return SYNCTHING_LISTENER.LISTENING;
}

/**
 * Notes what syncthing's listener for its peers is, the first time that is known.
 * @returns {Promise<void>}
 */
async function noteListenerState() {
  if (listenerState) return;
  const state = await readListenerState();
  if (!state) return;
  listenerState = state;
  log.info(`Syncthing's listener for its peers on port ${syncthingListenPort()} is known: ${state}`);
  fluxEventBus.publish('syncthing:listenerKnown', { state, port: syncthingListenPort() });
  listenerStateEvents.emit('known', state);
}

/**
 * Calls `listener` with what syncthing's listener for its peers is, once that is
 * known: now, if it already is.
 * @param {function(string): void} listener Called with a SYNCTHING_LISTENER value.
 * @returns {void}
 */
function onListenerStateKnown(listener) {
  if (listenerState) {
    listener(listenerState);
    return;
  }
  listenerStateEvents.once('known', listener);
}

/**
 * Function that adjusts syncthing folders and restarts the service if needed
 * @returns {Promise<void>}
 */
async function adjustSyncthing() {
  if (stc.aborted) return;

  log.info('Adjusting syncthing.');

  try {
    // best effort, as before: a read that fails leaves that block's settings
    // alone and the next pass retries, rather than abandoning the whole adjust
    const currentConfigOptions = await getConfigOptions().catch(() => null);
    const currentDefaultsFolderOptions = await getConfigDefaultsFolder().catch(() => null);
    // adjust configuration
    const newConfig = {
      globalAnnounceEnabled: false,
      localAnnounceEnabled: false,
      natEnabled: false, // let flux handle upnp and nat port mapping
    };
    // Behind the front proxy configd moves syncthing's listener with the node's port. TCP alone -
    // see syncthingMonitorHelpers.peerSyncthingAddresses.
    if (!socketPath()) newConfig.listenAddresses = [`tcp://:${syncthingListenPort()}`];
    const newConfigDefaultFolders = {
      syncOwnership: true,
      sendOwnership: true,
      syncXattrs: true,
      sendXattrs: true,
      maxConflicts: 0,
    };
    if (currentConfigOptions) {
      if (currentConfigOptions.globalAnnounceEnabled !== newConfig.globalAnnounceEnabled
        || currentConfigOptions.localAnnounceEnabled !== newConfig.localAnnounceEnabled
        || currentConfigOptions.natEnabled !== newConfig.natEnabled
        || (newConfig.listenAddresses && serviceHelper.ensureString(currentConfigOptions.listenAddresses) !== serviceHelper.ensureString(newConfig.listenAddresses))) {
        // patch our config
        await adjustConfigOptions('patch', newConfig);
      }
    }
    if (currentDefaultsFolderOptions) {
      if (currentDefaultsFolderOptions.syncOwnership !== newConfigDefaultFolders.syncOwnership
        || currentDefaultsFolderOptions.sendOwnership !== newConfigDefaultFolders.sendOwnership
        || currentDefaultsFolderOptions.syncXattrs !== newConfigDefaultFolders.syncXattrs
        || currentDefaultsFolderOptions.sendXattrs !== newConfigDefaultFolders.sendXattrs) {
        // patch our defaults folder config
        await adjustConfigDefaultsFolder('patch', newConfigDefaultFolders);
      }
    }
    // remove default folder
    // best effort: a configuration that cannot be read leaves the default folder
    // in place, exactly as an unsuccessful read did before
    const allFolders = await getConfigFolders().catch(() => []);
    if (allFolders.find((syncthingFolder) => syncthingFolder.id === 'default')) {
      await adjustConfigFolders('delete', undefined, 'default');
    }
  } catch (error) {
    log.error(error);
  }
}

/**
 * Sets up syncthing directory so current user can use it.
 * @returns {Promise<void>}
 */
async function configureDirectories() {
  if (stc.aborted) return;

  const user = os.userInfo().username;
  const owner = `${user}:${user}`;

  await serviceHelper.runCommand('mkdir', {
    params: ['-p', syncthingHomeDir()],
  });

  // eslint-disable-next-line no-restricted-syntax
  for (const dir of syncthingOwnedDirs()) {
    // eslint-disable-next-line no-await-in-loop
    await serviceHelper.runCommand('chown', {
      runAsRoot: true,
      params: [owner, dir],
    });
  }
}

/**
 * The node's own syncthing device id as already read, without asking syncthing.
 * The sentinel reads it on every pass; null until syncthing has first answered,
 * and again from a stop until it answers after it.
 * @returns {string|null}
 */
function heldDeviceId() {
  return cachedDeviceId;
}

// Syncthing's graceful stop sends each peer connection a close message and
// waits up to protocol.CloseTimeout - ten seconds - for it to go out, so a
// stop given less than that can find it still running.
const SYNCTHING_STOP_TIMEOUT_MS = 15 * 1000;
const SYNCTHING_KILL_TIMEOUT_MS = 5 * 1000;
const SYNCTHING_EXIT_POLL_MS = 250;

/**
 * The pgrep and pkill match for a syncthing in the host's PID namespace. An
 * app container's syncthing runs in its own, and is the app's. Run as root: a
 * non-root pgrep cannot read a root process's namespace, and matches nothing.
 * @returns {string[]}
 */
function hostSyncthingMatch() {
  return ['-x', 'syncthing', '--ns', '1', '--nslist', 'pid'];
}

/**
 * The syncthing processes running in the host's PID namespace.
 * @returns {Promise<string[]>}
 */
async function hostSyncthingPids() {
  const { stdout } = await serviceHelper.runCommand('pgrep', {
    runAsRoot: true,
    params: hostSyncthingMatch(),
    logError: false,
  });
  return (stdout ?? '').split('\n').map((pid) => pid.trim()).filter(Boolean);
}

/**
 * Whether a syncthing process is running in the host's PID namespace.
 * @returns {Promise<boolean>}
 */
async function syncthingProcessRunning() {
  return (await hostSyncthingPids()).length > 0;
}

/**
 * Waits for every syncthing process to exit.
 * @param {number} timeoutMs
 * @returns {Promise<boolean>} Whether none is left; false at the timeout, or
 *   once the controller is aborted.
 */
async function syncthingExitsWithin(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-await-in-loop
  while (await syncthingProcessRunning()) {
    if (stc.aborted || Date.now() >= deadline) return false;
    // eslint-disable-next-line no-await-in-loop
    await serviceHelper.delay(SYNCTHING_EXIT_POLL_MS);
  }
  return true;
}

// The node a syncthing identity was made for, recorded beside it in the
// syncthing home: { deviceId, collateral, generatedOnThisNode }. A copy of the home
// carries the record to another node, whose collateral then differs from it.
// `generatedOnThisNode` is true for an identity syncthing generated on the node the
// record names. An identity found in place is recorded without it, as it may have come
// with a copy.
const IDENTITY_RECORD_FILE = 'flux-identity.json';
// However many reasons arrive, the identity is replaced at most once in this
// window: each replacement costs every peer a re-pairing.
const IDENTITY_REGENERATION_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
let identityRegenerationReason = null;
let lastIdentityRegenerationAt = null;
let identityRecordChecked = false;
let lastIdentityFailure = null;
// Syncthing was started with no key by this process, and the identity it generated is not recorded whole.
let generatedByThisProcess = false;

/**
 * Ask for this node's syncthing identity to be replaced on the sentinel's next
 * pass. Only where FluxOS runs syncthing itself.
 * @param {string} reason
 * @returns {boolean} Whether the replacement was taken up.
 */
function requestIdentityRegeneration(reason) {
  if (!fluxosSupervisesSyncthing) return false;
  if (lastIdentityRegenerationAt !== null
    && monotonicMs() - lastIdentityRegenerationAt < IDENTITY_REGENERATION_MIN_INTERVAL_MS) return false;
  if (identityRegenerationReason === null) log.warn(`Syncthing identity to be replaced: ${reason}`);
  identityRegenerationReason = reason;
  return true;
}

/**
 * Replace this node's syncthing identity: its key pair is removed and syncthing stopped, and the
 * start that follows generates a new one.
 *
 * The key goes first. Syncthing reads it only as it starts, so one that cannot be removed leaves a
 * syncthing that runs, and the replacement still asked for. Past the key, a syncthing that does not
 * stop is found running the old identity by checkIdentityRecord, which asks again.
 * @returns {Promise<void>} Rejects when the identity was not replaced.
 */
async function regenerateIdentity() {
  const reason = identityRegenerationReason;
  const home = syncthingHomeDir();
  // eslint-disable-next-line no-restricted-syntax
  for (const file of ['key.pem', 'cert.pem']) {
    // eslint-disable-next-line no-await-in-loop
    const { error } = await serviceHelper.runCommand('rm', { runAsRoot: true, params: ['-f', path.join(home, file)], logError: false });
    if (error) throw error;
  }
  identityRegenerationReason = null;
  identityRecordChecked = false;
  await stopSyncthing();
  lastIdentityRegenerationAt = monotonicMs();
  log.warn(`Syncthing identity removed (${reason}); syncthing starts with a new one`);
  fluxEventBus.publish('syncthing:identityRegenerated', { reason });
}

/**
 * regenerateIdentity for the sentinel, which supervises syncthing whatever comes of it, and tries
 * again on its next pass. A failure is logged once, until another kind or a replacement.
 * @returns {Promise<void>}
 */
async function tryRegenerateIdentity() {
  try {
    await regenerateIdentity();
    lastIdentityFailure = null;
  } catch (error) {
    fluxEventBus.count('syncthing:identityReplacement', 'failed');
    if (error.message === lastIdentityFailure) return;
    lastIdentityFailure = error.message;
    log.error(`Syncthing identity not replaced, tried again on each pass: ${error.message}`);
  }
}

/**
 * This node's collateral as an outpoint, or null while it cannot be read.
 * @returns {Promise<string|null>}
 */
async function ownCollateral() {
  return generalService.obtainNodeCollateralInformation()
    .then(({ txhash, txindex }) => `${txhash}:${txindex}`, () => null);
}

/**
 * @returns {Promise<?object>} The identity record, or null when there is none to read.
 */
async function readIdentityRecord() {
  return fs.readFile(path.join(syncthingHomeDir(), IDENTITY_RECORD_FILE), 'utf8').then(JSON.parse).catch(() => null);
}

/**
 * Before syncthing is started: with no key in its home it generates an identity, and the
 * record says so ahead of it, without the device ID, which checkIdentityRecord adds.
 * Nothing is recorded while this node's collateral is not known: a machine image taken
 * then would carry the record, and the identity, to every machine made from it. This
 * process remembers it instead, and checkIdentityRecord records it once the collateral is.
 * @returns {Promise<void>}
 */
async function recordIdentityGeneration() {
  const home = syncthingHomeDir();
  const keyIsAbsent = await fs.access(path.join(home, 'key.pem')).then(() => false, (error) => error.code === 'ENOENT');
  if (!keyIsAbsent) return;
  generatedByThisProcess = true;
  const collateral = await ownCollateral();
  if (!collateral) return;
  await fs.writeFile(path.join(home, IDENTITY_RECORD_FILE), JSON.stringify({ collateral, generatedOnThisNode: true }))
    .catch((error) => log.warn(`Syncthing is about to generate this node's identity, which could not be recorded: ${error.message}`));
}

/**
 * Whether syncthing generated this identity on this node. No other node can then hold it but
 * by a copy of this one's home, which replaces it there. False when the record does not
 * say so of this node, as one that came with a copy does not, or when it or this node's
 * collateral cannot be read.
 * @param {string} deviceId
 * @returns {Promise<boolean>}
 */
async function identityGeneratedOnThisNode(deviceId) {
  const record = await readIdentityRecord();
  if (record?.generatedOnThisNode !== true || record.deviceId !== deviceId) return false;
  return record.collateral === await ownCollateral();
}

/**
 * Check the running identity against the node it was made for, once per process
 * and after each replacement. An identity recorded for another collateral, and
 * still the one syncthing runs, came with a copy of another node's syncthing
 * home: its replacement is asked for on every pass until it is made. Any other difference is recorded as it now stands.
 * Waits, unrecorded, for syncthing's device ID and the node's collateral.
 * @param {?string} deviceId The device ID syncthing runs, or null before it has
 *   answered.
 * @returns {Promise<void>}
 */
async function checkIdentityRecord(deviceId) {
  if (identityRecordChecked || !deviceId) return;
  const collateral = await ownCollateral();
  if (!collateral) return;
  const record = await readIdentityRecord();
  if (record?.deviceId === deviceId && record.collateral !== collateral) {
    requestIdentityRegeneration(`it was made for the node with collateral ${record.collateral}`);
    return;
  }
  if (record?.deviceId !== deviceId || record.collateral !== collateral) {
    const recordedAhead = record?.generatedOnThisNode === true && !record.deviceId && record.collateral === collateral;
    const generatedOnThisNode = generatedByThisProcess || recordedAhead;
    await fs.writeFile(
      path.join(syncthingHomeDir(), IDENTITY_RECORD_FILE),
      JSON.stringify({ deviceId, collateral, ...(generatedOnThisNode && { generatedOnThisNode }) }),
    );
  }
  generatedByThisProcess = false;
  identityRecordChecked = true;
}

/**
 * Stops syncthing if it is running, and returns once it has exited: a syncthing
 * started while the last one still holds its lock exits at once.
 *
 * Throws when it is still running after SIGKILL, so nothing is started beside it.
 * @returns {Promise<void>}
 */
async function stopSyncthing() {
  // The device id is derived from syncthing's cert; a stop is the only window in
  // which that cert could be replaced, so the cached id is dropped here.
  cachedDeviceId = null;
  // The next syncthing is a new process, announced in its turn.
  ownersByNumberAnnounced = false;
  if (stc.aborted) return;

  if (!(await syncthingProcessRunning())) return;

  log.info('Stopping syncthing service gracefully');
  await serviceHelper.runCommand('pkill', {
    runAsRoot: true,
    params: hostSyncthingMatch(),
    logError: false,
  });
  if (await syncthingExitsWithin(SYNCTHING_STOP_TIMEOUT_MS)) return;
  if (stc.aborted) return;

  log.warn(`Syncthing is still running ${SYNCTHING_STOP_TIMEOUT_MS / 1000}s after SIGTERM; sending SIGKILL`);
  await serviceHelper.runCommand('pkill', {
    runAsRoot: true,
    params: ['-KILL', ...hostSyncthingMatch()],
    logError: false,
  });
  if (await syncthingExitsWithin(SYNCTHING_KILL_TIMEOUT_MS)) return;
  if (stc.aborted) return;

  throw new Error(`Syncthing is still running ${SYNCTHING_KILL_TIMEOUT_MS / 1000}s after SIGKILL; not starting another`);
}

/**
 * Calls for syncthing servie to stop, and waits for it to happen.
 * @returns {Promise<void>}
 */
async function stopSyncthingSentinel() {
  log.info('Stopping syncthing sentinel');
  await stc.abort();
  // so axios gets a new sigal
  axiosCache.reset();
  // Stop metrics collection
  stopMetricsCollection(); // eslint-disable-line no-use-before-define
  // Cleared last: a start arriving during the stop is a second sentinel beside
  // the one being torn down.
  sentinelStarted = false;
  log.info('Syncthing sentinel stopped');
}

// syncthing resolves owners against the numeric id tables (numericIdTables.js)
// in place of the host's user and group names, so every owner travels as its
// number and a change of owner alone is a change. It runs in a mount namespace
// of its own whose /etc is a directory of its own: the tables bound as passwd
// and group, and every other entry a link into the host's /etc, bound live at
// "$3". A table bound over the host's file would be dropped the moment the host
// replaced that file, as useradd and groupadd do; a file in a directory nothing
// else writes is never replaced. An entry the host adds to /etc after syncthing
// starts reaches it at its next start. The table paths are "$1" and "$2", and
// syncthing's own arguments follow "$3".
//
// The namespace is a slave of the host's, so an app volume mounted after
// syncthing starts reaches it, and its own mounts reach nothing else. A slave
// receives only from a shared mount, which systemd makes of every mount at boot
// and FluxOS makes of the one holding the app volumes where it is not.
const NUMERIC_ID_SYNCTHING = 'mount --rbind /etc "$3"'
  + ' && mount -t tmpfs -o size=1m,mode=0755 syncthing-etc /etc'
  + ' && for e in "$3"/* "$3"/.[!.]*; do n="${e##*/}"; case "$n" in passwd|group|"*"|".[!.]*") continue;; esac;'
  + ' if [ -L "$e" ]; then ln -s "$(readlink "$e")" "/etc/$n"; else ln -s "$e" "/etc/$n"; fi || exit 1; done'
  + ' && : > /etc/passwd && : > /etc/group'
  + ' && mount --bind "$1" /etc/passwd && mount --bind "$2" /etc/group && shift 3 && exec syncthing "$@"';

/**
 * Where this node keeps the numeric id tables syncthing is given, and the
 * directory the host's /etc is bound on inside syncthing's namespace.
 * @returns {{dir: string, passwd: string, group: string, hostEtc: string}}
 */
function numericIdTablePaths() {
  const dir = path.join(syncthingHomeDir(), 'numeric-ids');
  return {
    dir, passwd: path.join(dir, 'passwd'), group: path.join(dir, 'group'), hostEtc: path.join(dir, 'host-etc'),
  };
}

/**
 * Writes the numeric id tables unless both are already on disk as
 * TABLES_SHA256 names them.
 * @param {'start'|'launch'} moment The sentinel's first pass, or a launch of syncthing
 * @returns {Promise<void>}
 */
async function ensureNumericIdTables(moment) {
  const tables = numericIdTablePaths();
  await fs.mkdir(tables.dir, { recursive: true });
  const [passwd, group] = await Promise.all([
    fs.readFile(tables.passwd, 'utf8').catch(() => null),
    fs.readFile(tables.group, 'utf8').catch(() => null),
  ]);
  if (passwd === null || group === null || tablesSha256(passwd, group) !== TABLES_SHA256) {
    await fs.writeFile(tables.passwd, passwdTable());
    await fs.writeFile(tables.group, groupTable());
  }
  numericIdTablesChecked = true;
  fluxEventBus.count('syncthing:idTablesChecked', moment);
}

/**
 * What the syncthing processes running in the host's PID namespace resolve
 * owners against, read through each process's own view of the filesystem.
 * @returns {Promise<'numeric'|'names'|'absent'|'unknown'>} numeric when every
 *   process's passwd and group are this node's numeric id tables, names when
 *   any process's are not, absent when none runs, unknown when the answer
 *   could not be read.
 */
async function syncthingOwnerView() {
  const pids = await hostSyncthingPids();
  if (!pids.length) return 'absent';

  // A bind mount is the file itself: same device, same inode.
  const tables = numericIdTablePaths();
  const seen = pids.flatMap((pid) => [`/proc/${pid}/root/etc/passwd`, `/proc/${pid}/root/etc/group`]);
  const { stdout, error } = await serviceHelper.runCommand('stat', {
    runAsRoot: true,
    params: ['-L', '-c', '%d:%i', tables.passwd, tables.group, ...seen],
    logError: false,
  });
  // A process that exited between the two reads is not evidence either way.
  if (error) return 'unknown';
  const [passwdId, groupId, ...processIds] = stdout.trim().split('\n');
  const bound = processIds.every((id, i) => id === (i % 2 === 0 ? passwdId : groupId));
  return bound ? 'numeric' : 'names';
}

/**
 * Announces, once per syncthing process, that it resolves owners by number.
 */
function noteOwnersByNumber() {
  if (ownersByNumberAnnounced) return;
  ownersByNumberAnnounced = true;
  log.info('Syncthing resolves owners against the numeric id tables; folder ownership travels by number');
  fluxEventBus.publish('syncthing:ownersByNumber', {});
}

/**
 * Why a private mount namespace cannot give syncthing the numeric id tables
 * here, asked by trying its first mount on its own.
 * @param {{hostEtc: string}} tables
 * @returns {Promise<string>}
 */
async function numericIdLaunchFailure(tables) {
  const { error } = await serviceHelper.runCommand('unshare', {
    runAsRoot: true,
    params: ['--mount', '--propagation', 'slave', 'mount', '--rbind', '/etc', tables.hostEtc],
    logError: false,
  });
  return error ? error.message : 'a private mount namespace with the numeric id tables can be made, and syncthing still did not start';
}

/**
 * The path itself when it exists, otherwise its nearest ancestor that does.
 * @param {string} target
 * @returns {Promise<string>}
 */
async function nearestExistingPath(target) {
  let candidate = target;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await fs.stat(candidate);
      return candidate;
    } catch {
      const parent = path.dirname(candidate);
      if (parent === candidate) return candidate;
      candidate = parent;
    }
  }
}

/**
 * The mount that holds, or will hold, the app volumes, and how it propagates:
 * shared when a volume mounted on it later reaches a namespace that is its
 * slave.
 * @returns {Promise<{target: string, propagation: string}|null>} findmnt's
 *   TARGET and PROPAGATION fields, or null when unreadable
 */
async function appVolumesMount() {
  const { stdout, error } = await serviceHelper.runCommand('findmnt', {
    params: ['-J', '-o', 'TARGET,PROPAGATION', '-T', await nearestExistingPath(appsFolderPath)],
    logError: false,
  });
  if (error) return null;
  try {
    const [mount] = JSON.parse(stdout).filesystems;
    return mount?.target ? { target: mount.target, propagation: mount.propagation ?? '' } : null;
  } catch {
    return null;
  }
}

/**
 * The mount that holds the app volumes, made shared when it is not: on every
 * node that can mount an app volume, FluxOS has the privilege to. That mount
 * alone: every app volume is mounted directly on it, and the mounts below it
 * keep their own propagation.
 * @returns {Promise<{target: string, propagation: string}|null>} as appVolumesMount
 */
async function sharedAppVolumesMount() {
  const isShared = (mount) => Boolean(mount?.propagation.split(',').includes('shared'));
  const mount = await appVolumesMount();
  if (!mount || isShared(mount)) return mount;
  const { error } = await serviceHelper.runCommand('mount', {
    runAsRoot: true,
    hostMountNamespace: true,
    params: ['--make-shared', mount.target],
    logError: false,
  });
  if (error) {
    log.warn(`The mount ${mount.target} propagates as '${mount.propagation}' and could not be made shared: ${error.message}`);
    return mount;
  }
  log.info(`Made the mount ${mount.target} shared, from '${mount.propagation}', so app volumes mounted after syncthing starts reach it`);
  fluxEventBus.count('syncthing:appVolumesMountShared');
  return appVolumesMount();
}

/**
 * Keeps the supervised syncthing up, and resolving owners against the numeric
 * id tables. A syncthing that answers but resolves them against anything else
 * is replaced like one that does not answer.
 * @param {boolean} installed If syncthing is installed
 * @returns {Promise<void>}
 */
async function ensureSyncthingRunning(installed) {
  const tables = numericIdTablePaths();
  // The owner view below compares syncthing's passwd and group with these
  // files, so they exist before it is first read.
  const checkedAtStart = !numericIdTablesChecked;
  if (checkedAtStart) await ensureNumericIdTables('start');
  if (installed && (await probeSyncthing()).ok) {
    const view = await syncthingOwnerView();
    if (view === 'numeric') {
      noteOwnersByNumber();
      return;
    }
    if (view !== 'names') return;
    log.warn('Syncthing is running with the host\'s user and group names. Restarting it with the numeric id tables.');
    fluxEventBus.publish('syncthing:namesVisible', {});
  } else {
    log.error('Unable to get syncthing deviceId. Reconfiguring syncthing.');
  }
  await stopSyncthing();
  await installSyncthingIdempotently();
  await configureDirectories();

  const syncthingHome = syncthingHomeDir();
  const logFile = path.join(syncthingHome, 'syncthing.log');

  // A syncthing that cannot see the volumes mounted after it starts would sync
  // the bare mountpoints beneath them.
  const appVolumes = await sharedAppVolumesMount();
  const propagation = appVolumes?.propagation;
  if (!propagation?.split(',').includes('shared')) {
    fluxEventBus.count('syncthing:launchFailed');
    log.error(`Syncthing is not started: the mount holding ${appsFolderPath} propagates as '${propagation ?? 'unreadable'}', not shared, so app volumes mounted after syncthing starts would never reach it`);
    return;
  }

  if (!checkedAtStart) await ensureNumericIdTables('launch');
  await fs.mkdir(tables.hostEtc, { recursive: true });

  await recordIdentityGeneration();

  log.info('Spawning Syncthing instance...');

  // if nodeJS binary has the CAP_SETUID capability, can then set the uid to 0,
  // without having to call sudo. IMO, Flux should be run as it's own user, not just
  // whatever the operator installed as.
  // this can throw

  // Started through a shell that backgrounds it and exits, so syncthing is not
  // a descendant of FluxOS. pm2 stops and restarts FluxOS by signalling every
  // process in its tree, and syncthing has to keep running through that: across
  // a restart, and through the drain FluxOS runs over it while it shuts down.
  // Started paused: every folder and device waits for the monitor, which resumes
  // the devices and unpauses each folder once its role is decided.
  childProcess.spawn(
    // Quoted: every path comes from SYNCTHING_PATH, and this runs through a shell.
    `sudo nohup unshare --mount --propagation slave sh -c '${NUMERIC_ID_SYNCTHING}' syncthing '${tables.passwd}' '${tables.group}' '${tables.hostEtc}' `
    + `--logfile '${logFile}' --logflags=3 --log-max-old-files=2 --log-max-size=26214400 --allow-newer-config --no-browser --paused --home '${syncthingHome}' >/dev/null 2>&1 </dev/null &`,
    { shell: true },
  ).unref();

  // let syncthing set itself up
  await stc.sleep(5 * 1000);

  const view = await syncthingOwnerView();
  if (view === 'numeric') {
    noteOwnersByNumber();
  } else if (view === 'absent') {
    fluxEventBus.count('syncthing:launchFailed');
    log.error(`Syncthing did not start with the numeric id tables: ${await numericIdLaunchFailure(tables)}`);
  }
}

/**
 * Main syncthing runner. Controller (stc) will loop this function
 * @returns {number} ms until next iteration
 */
async function runSyncthingSentinel() {
  await stc.lock.enable();

  let installed = axiosCache.axiosInstance;
  if (!installed) {
    installed = await axiosCache.createInstance();
  }

  try {
    if (fluxosSupervisesSyncthing) {
      if (identityRegenerationReason !== null) await tryRegenerateIdentity();
      await ensureSyncthingRunning(installed);
      fluxEventBus.count('syncthing:supervisionPass');
    }

    // The health signal is maintained here, deliberately, on every node type -
    // not as a side effect of peer deviceid requests, and not skipped on Arcane.
    await refreshSyncthingHealth();

    if (stc.aborted) return 0;

    if (fluxosSupervisesSyncthing) {
      await checkIdentityRecord(cachedDeviceId)
        .catch((error) => log.error(`Syncthing identity record not written, tried again on the next pass: ${error.message}`));
    }

    // every 8 minutes call adjustSyncthing to check service folders
    // this will also run on first iteration
    if (stc.loopCount % 8 === 0) {
      stc.resetLoopCount();
      await adjustSyncthing();
    }

    await noteListenerState();

    return SYNCTHING_SENTINEL_INTERVAL_MS;
  } catch (error) {
    if (error.name === 'AbortError') return 0;

    await noteListenerState();

    log.error(error);
    return 2 * SYNCTHING_SENTINEL_INTERVAL_MS;
  } finally {
    stc.lock.disable();
  }
}

/**
 * Starts the main syncthing monitoring loop. Start-once, because boot asks more
 * than once: startFluxFunctions retries itself every 15s after a throw and each
 * retry arrives here. The loop and the metrics interval already refuse a second
 * start; the stamp and the binary wait above them do not, so the guard sits at
 * the top. Restarting the window on every retry would leave a node whose
 * syncthing never answered permanently unmeasured - the one state that refuses
 * nobody - and stack another binary waiter on each pass.
 * @returns {Promise<void>}
 */
async function startSyncthingSentinel() {
  if (sentinelStarted) return;
  sentinelStarted = true;

  noteMeasurementStarted();

  while (fluxosSupervisesSyncthing && !syncthingBinaryPresent) {
    // eslint-disable-next-line no-await-in-loop
    const { error } = await serviceHelper.runCommand('syncthing', { logError: false, params: ['--version'] });

    if (error) log.warn('Unable to find syncthing excutable... trying again in 15s.');

    // eslint-disable-next-line no-await-in-loop
    syncthingBinaryPresent = !error || await serviceHelper.delay(15 * 1000);
  }

  // idempotent
  stc.startLoop(runSyncthingSentinel);

  // Start metrics collection (every 60 seconds by default)
  startMetricsCollection(60_000); // eslint-disable-line no-use-before-define
}

/**
 * Test helper: puts the node in a measured state and moves the last-healthy
 * stamp so isRunning() answers `value`.
 * @param {Boolean} value
 */
function setSyncthingRunningState(value) {
  measurementStartedAt = monotonicMs() - SYNCTHING_HEALTH_WINDOW_MS;
  lastHealthyProbeAt = value ? monotonicMs() : monotonicMs() - SYNCTHING_HEALTH_WINDOW_MS;
  lastReportedHealth = value ? SYNCTHING_HEALTH.OK : SYNCTHING_HEALTH.UNHEALTHY;
}

/**
 * Test helper: unsets the measurement stamp and the start latch, as on a node
 * whose sentinel has not started.
 */
function setSyncthingUnmeasured() {
  measurementStartedAt = null;
  lastHealthyProbeAt = null;
  lastReportedHealth = SYNCTHING_HEALTH.UNMEASURED;
  sentinelStarted = false;
}

/**
 * Test helper: sets whether this process has checked the numeric id tables.
 * @param {boolean} value
 */
function setNumericIdTablesChecked(value) {
  numericIdTablesChecked = value;
}

/**
 * Test helper: sets whether the running syncthing has been announced as
 * resolving no names.
 * @param {boolean} value
 */
function setOwnersByNumberAnnounced(value) {
  ownersByNumberAnnounced = value;
}

function setListenerState(value) {
  listenerState = value;
}

/**
 * Test helper: clears the cached device id and restores the health window.
 */
function resetDeviceIdCache() {
  cachedDeviceId = null;
  measurementStartedAt = monotonicMs() - SYNCTHING_HEALTH_WINDOW_MS;
  lastHealthyProbeAt = monotonicMs();
  lastReportedHealth = SYNCTHING_HEALTH.OK;
}

// handy for testing
if (require.main === module) {
  startSyncthingSentinel();

  process.stdin.on('data', async (data) => {
    const cmd = data.toString().trim();
    if (cmd === 'start') startSyncthingSentinel();
    if (cmd === 'stop') await stopSyncthingSentinel();
  });
}

// === METRICS AND MONITORING ===

/**
 * Storage for metrics history
 */
const metricsHistory = {
  snapshots: [],
  maxSnapshots: 100, // Keep last 100 snapshots
};

/**
 * Collects comprehensive metrics from Syncthing
 * @returns {Promise<object>} Aggregated metrics object
 */
async function collectSyncthingMetrics() {
  try {
    const timestamp = Date.now();
    const metrics = {
      timestamp,
      health: {
        status: 'unknown',
        error: null,
      },
      system: {
        status: 'unknown',
        uptime: 0,
        cpuPercent: 0,
        error: null,
      },
      connections: {
        total: 0,
        connected: 0,
        devices: {},
        error: null,
      },
      folders: {
        total: 0,
        syncing: 0,
        idle: 0,
        error: 0,
        details: {},
      },
      stats: {
        device: null,
        folder: null,
        error: null,
      },
      errors: {
        system: [],
        folder: {},
      },
      overall: {
        healthy: true,
        syncProgress: 0,
        issues: [],
      },
    };

    // Collect health status
    try {
      const healthResponse = await performRequest('get', '/rest/noauth/health');
      if (healthResponse.status === 'success') {
        metrics.health.status = healthResponse.data?.status || 'ok';
      } else {
        metrics.health.error = healthResponse.data?.message || 'Unknown error';
        metrics.overall.healthy = false;
        metrics.overall.issues.push('Health check failed');
      }
    } catch (error) {
      metrics.health.error = error.message;
      metrics.overall.healthy = false;
      metrics.overall.issues.push(`Health check error: ${error.message}`);
    }

    // Collect system status
    try {
      const systemResponse = await performRequest('get', '/rest/system/status');
      if (systemResponse.status === 'success') {
        const systemData = systemResponse.data;
        metrics.system = {
          status: 'ok',
          uptime: systemData.uptime || 0,
          cpuPercent: systemData.cpuPercent || 0,
          goroutines: systemData.goroutines || 0,
          myID: systemData.myID || '',
          pathSeparator: systemData.pathSeparator || '/',
          startTime: systemData.startTime || '',
          error: null,
        };
      } else {
        metrics.system.error = systemResponse.data?.message || 'Failed to get system status';
        metrics.overall.issues.push('System status unavailable');
      }
    } catch (error) {
      metrics.system.error = error.message;
      metrics.overall.issues.push(`System status error: ${error.message}`);
    }

    // Collect connections
    try {
      const connectionsResponse = await performRequest('get', '/rest/system/connections');
      if (connectionsResponse.status === 'success') {
        const connectionsData = connectionsResponse.data;
        const devices = connectionsData.connections || {};
        let connected = 0;
        const deviceDetails = {};

        Object.keys(devices).forEach((deviceId) => {
          const device = devices[deviceId];
          if (device.connected) {
            connected += 1;
          }
          deviceDetails[deviceId] = {
            connected: device.connected || false,
            address: device.address || '',
            clientVersion: device.clientVersion || '',
            type: device.type || '',
            inBytesTotal: device.inBytesTotal || 0,
            outBytesTotal: device.outBytesTotal || 0,
          };
        });

        metrics.connections = {
          total: Object.keys(devices).length,
          connected,
          devices: deviceDetails,
          error: null,
        };
      } else {
        metrics.connections.error = connectionsResponse.data?.message || 'Failed to get connections';
      }
    } catch (error) {
      metrics.connections.error = error.message;
    }

    // Collect folder statistics
    try {
      const statsResponse = await performRequest('get', '/rest/stats/folder');
      if (statsResponse.status === 'success') {
        metrics.stats.folder = statsResponse.data;
      }
    } catch (error) {
      metrics.stats.error = error.message;
    }

    // Collect device statistics
    try {
      const deviceStatsResponse = await performRequest('get', '/rest/stats/device');
      if (deviceStatsResponse.status === 'success') {
        metrics.stats.device = deviceStatsResponse.data;
      }
    } catch (error) {
      if (!metrics.stats.error) metrics.stats.error = error.message;
    }

    // Collect folder status (get config first to know which folders exist)
    try {
      const configResponse = await performRequest('get', '/rest/config/folders');
      if (configResponse.status === 'success' && Array.isArray(configResponse.data)) {
        const folders = configResponse.data;
        metrics.folders.total = folders.length;
        let totalGlobalBytes = 0;
        let totalInSyncBytes = 0;

        // eslint-disable-next-line no-restricted-syntax
        for (const folder of folders) {
          const folderId = folder.id;
          try {
            // Get folder status
            // eslint-disable-next-line no-await-in-loop
            const statusResponse = await performRequest('get', `/rest/db/status?folder=${folderId}`);
            if (statusResponse.status === 'success') {
              const folderStatus = statusResponse.data;
              const state = folderStatus.state || 'unknown';
              const globalBytes = folderStatus.globalBytes || 0;
              const inSyncBytes = folderStatus.inSyncBytes || 0;
              const needBytes = folderStatus.needBytes || 0;
              const pullErrors = folderStatus.pullErrors || 0;
              const errors = folderStatus.errors || 0;

              metrics.folders.details[folderId] = {
                label: folder.label || folderId,
                state,
                globalBytes,
                inSyncBytes,
                needBytes,
                pullErrors,
                errors,
                syncPercentage: globalBytes > 0 ? ((inSyncBytes / globalBytes) * 100).toFixed(2) : 100,
              };

              totalGlobalBytes += globalBytes;
              totalInSyncBytes += inSyncBytes;

              // Count states
              if (state === 'syncing' || state === 'sync-preparing') {
                metrics.folders.syncing += 1;
              } else if (state === 'idle') {
                metrics.folders.idle += 1;
              } else if (state === 'error') {
                metrics.folders.error += 1;
                metrics.overall.issues.push(`Folder ${folder.label || folderId} in error state`);
              }

              // Track errors
              if (errors > 0 || pullErrors > 0) {
                metrics.errors.folder[folderId] = {
                  pullErrors,
                  errors,
                };
                metrics.overall.issues.push(`Folder ${folder.label || folderId} has ${errors + pullErrors} error(s)`);
                // The counts alone cannot be diagnosed from a log dump -
                // surface the file-level causes, bounded so a sick folder
                // cannot flood the log.
                // eslint-disable-next-line no-await-in-loop
                const folderErrorsResponse = await getFolderIdErrors(folderId);
                const fileErrors = folderErrorsResponse.status === 'success' ? (folderErrorsResponse.data?.errors ?? []) : [];
                const shown = fileErrors.slice(0, 5);
                shown.forEach((fileError) => {
                  log.error(`Syncthing folder ${folder.label || folderId}: ${fileError.path}: ${fileError.error}`);
                });
                if (fileErrors.length > shown.length) {
                  log.error(`Syncthing folder ${folder.label || folderId}: ${fileErrors.length - shown.length} further file error(s) not shown`);
                }
              }
            }
          } catch (error) {
            log.warn(`Failed to get status for folder ${folderId}: ${error.message}`);
            metrics.folders.details[folderId] = {
              label: folder.label || folderId,
              state: 'unknown',
              error: error.message,
            };
          }
        }

        // Calculate overall sync progress
        if (totalGlobalBytes > 0) {
          metrics.overall.syncProgress = parseFloat(((totalInSyncBytes / totalGlobalBytes) * 100).toFixed(2));
        } else {
          metrics.overall.syncProgress = 100;
        }

        // Update overall health based on folder states
        if (metrics.folders.error > 0) {
          metrics.overall.healthy = false;
        }
      }
    } catch (error) {
      metrics.folders.error = error.message;
      metrics.overall.issues.push(`Failed to collect folder metrics: ${error.message}`);
    }

    // Drain syncthing's system error buffer. The buffer is cumulative for
    // the daemon's lifetime and the daemon outlives FluxOS restarts, so each
    // entry is an occurrence, not a state: log its content, clear the
    // buffer, and report unhealthy only for the pass the errors arrived in.
    try {
      const errorsResponse = await performRequest('get', '/rest/system/error');
      if (errorsResponse.status === 'success' && errorsResponse.data?.errors?.length) {
        metrics.errors.system = errorsResponse.data.errors;
        metrics.overall.healthy = false;
        metrics.overall.issues.push(`${metrics.errors.system.length} syncthing system error(s) this pass`);
        metrics.errors.system.forEach((systemError) => {
          log.error(`Syncthing system error at ${systemError.when}: ${systemError.message}`);
        });
        const clearResponse = await performRequest('post', '/rest/system/error/clear');
        if (clearResponse.status !== 'success') {
          log.warn(`Failed to clear syncthing system errors, they will re-log next pass: ${clearResponse.data?.message}`);
        }
      }
    } catch (error) {
      log.warn(`Failed to get system errors: ${error.message}`);
    }

    return metrics;
  } catch (error) {
    log.error(`Failed to collect syncthing metrics: ${error.message}`);
    return {
      timestamp: Date.now(),
      error: error.message,
      overall: { healthy: false, issues: [`Metrics collection failed: ${error.message}`] },
    };
  }
}

/**
 * Saves a metrics snapshot to history
 * @param {object} metrics Metrics object to save
 */
function saveMetricsSnapshot(metrics) {
  metricsHistory.snapshots.push(metrics);

  // Keep only the last N snapshots
  if (metricsHistory.snapshots.length > metricsHistory.maxSnapshots) {
    metricsHistory.snapshots.shift();
  }
}

/**
 * Gets current syncthing metrics
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Current metrics
 */
async function getSyncthingMetrics(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    let response = null;
    if (authorized === true) {
      const metrics = await collectSyncthingMetrics();
      response = messageHelper.createDataMessage(metrics);
    } else {
      response = messageHelper.errUnauthorizedMessage();
    }
    return res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(error.message, error.name, error.code);
    return res.json(errorResponse);
  }
}

/**
 * Gets syncthing health summary
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Health summary
 */
async function getSyncthingHealthSummary(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    let response = null;
    if (authorized === true) {
      const metrics = await collectSyncthingMetrics();
      const summary = {
        timestamp: metrics.timestamp,
        healthy: metrics.overall.healthy,
        syncProgress: metrics.overall.syncProgress,
        issues: metrics.overall.issues,
        health: {
          status: metrics.health.status,
          error: metrics.health.error,
        },
        system: {
          uptime: metrics.system.uptime,
          status: metrics.system.status,
        },
        connections: {
          connected: metrics.connections.connected,
          total: metrics.connections.total,
        },
        folders: {
          total: metrics.folders.total,
          syncing: metrics.folders.syncing,
          idle: metrics.folders.idle,
          error: metrics.folders.error,
        },
        errors: {
          systemErrors: metrics.errors.system.length,
          folderErrors: Object.keys(metrics.errors.folder).length,
        },
      };
      response = messageHelper.createDataMessage(summary);
    } else {
      response = messageHelper.errUnauthorizedMessage();
    }
    return res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(error.message, error.name, error.code);
    return res.json(errorResponse);
  }
}

/**
 * Gets syncthing metrics history
 * @param {object} req Request.
 * @param {object} res Response.
 * @returns {object} Metrics history
 */
async function getSyncthingMetricsHistory(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    let response = null;
    if (authorized === true) {
      let { limit } = req.params;
      limit = limit || req.query.limit || metricsHistory.maxSnapshots;
      limit = parseInt(limit, 10);

      const snapshots = metricsHistory.snapshots.slice(-limit);
      response = messageHelper.createDataMessage({
        snapshots,
        count: snapshots.length,
        maxSnapshots: metricsHistory.maxSnapshots,
      });
    } else {
      response = messageHelper.errUnauthorizedMessage();
    }
    return res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(error.message, error.name, error.code);
    return res.json(errorResponse);
  }
}

/**
 * Periodic metrics collection (called by sentinel or scheduler)
 * @returns {Promise<object|void>} Collected metrics or void
 */
async function collectAndSaveMetrics() {
  try {
    if (!isRunning()) {
      log.debug('Syncthing not running, skipping metrics collection');
      return undefined;
    }

    const metrics = await collectSyncthingMetrics();
    saveMetricsSnapshot(metrics);

    // Log warnings for any issues
    if (!metrics.overall.healthy) {
      log.warn(`Syncthing health issues detected: ${metrics.overall.issues.join(', ')}`);
    }

    return metrics;
  } catch (error) {
    log.error(`Error in periodic metrics collection: ${error.message}`);
    return undefined;
  }
}

/**
 * Starts periodic metrics collection
 * @param {number} intervalMs Interval in milliseconds (default: 60000 = 1 minute)
 */
let metricsCollectionInterval = null;
function startMetricsCollection(intervalMs = 60_000) {
  if (metricsCollectionInterval) {
    log.info('Metrics collection already running');
    return;
  }

  log.info(`Starting syncthing metrics collection with ${intervalMs}ms interval`);
  metricsCollectionInterval = setInterval(collectAndSaveMetrics, intervalMs);

  // Collect initial metrics immediately
  collectAndSaveMetrics();
}

/**
 * Stops periodic metrics collection
 */
function stopMetricsCollection() {
  if (metricsCollectionInterval) {
    clearInterval(metricsCollectionInterval);
    metricsCollectionInterval = null;
    log.info('Stopped syncthing metrics collection');
  }
}

/**
 * Gets comprehensive peer sync diagnostics for all folders
 * Identifies:
 * - Which peers are connected/disconnected
 * - Local sync status vs global
 * - Whether peers have more updated data
 * - Sync issues and recommendations
 * @returns {Promise<Object>} Peer sync diagnostics
 */
async function getPeerSyncDiagnostics() {
  try {
    // Get config for folders and devices
    const configResponse = await performRequest('get', '/rest/config');
    if (!configResponse || configResponse.status !== 'success') {
      throw new Error('Failed to fetch Syncthing configuration');
    }
    const syncthingConfig = configResponse.data;

    // Get system connections status
    const connectionsResponse = await performRequest('get', '/rest/system/connections');
    if (!connectionsResponse || connectionsResponse.status !== 'success') {
      throw new Error('Failed to fetch connection status');
    }
    const connections = connectionsResponse.data.connections || {};

    // Get local device ID
    const statusResponse = await performRequest('get', '/rest/system/status');
    const localDeviceId = statusResponse?.data?.myID || 'unknown';

    const diagnostics = {
      timestamp: Date.now(),
      localDeviceId,
      summary: {
        totalFolders: 0,
        foldersWithIssues: 0,
        cannotSyncFolders: [],
        peersMoreUpdated: [],
        disconnectedPeers: [],
        connectedPeers: [],
      },
      folders: {},
      devices: {},
      issues: [],
      recommendations: [],
    };

    // Build device info map
    const deviceMap = {};
    // eslint-disable-next-line no-restricted-syntax
    for (const device of (syncthingConfig.devices || [])) {
      if (device.deviceID === localDeviceId) {
        deviceMap[device.deviceID] = {
          name: device.name || 'Local',
          isLocal: true,
          connected: true,
        };
      } else {
        const connInfo = connections[device.deviceID] || {};
        const isConnected = connInfo.connected || false;
        deviceMap[device.deviceID] = {
          name: device.name || device.deviceID.substring(0, 7),
          isLocal: false,
          connected: isConnected,
          address: connInfo.address || 'N/A',
          clientVersion: connInfo.clientVersion || 'N/A',
          inBytesTotal: connInfo.inBytesTotal || 0,
          outBytesTotal: connInfo.outBytesTotal || 0,
        };

        if (isConnected) {
          diagnostics.summary.connectedPeers.push(device.deviceID);
        } else {
          diagnostics.summary.disconnectedPeers.push(device.deviceID);
        }
      }
    }
    diagnostics.devices = deviceMap;

    // Analyze each folder
    const folders = syncthingConfig.folders || [];
    diagnostics.summary.totalFolders = folders.length;

    // eslint-disable-next-line no-restricted-syntax
    for (const folder of folders) {
      const folderId = folder.id;
      const folderDiagnostic = {
        id: folderId,
        label: folder.label || folderId,
        type: folder.type,
        devices: [],
        localStatus: null,
        peerStatuses: [],
        issues: [],
        canSync: true,
        peersAreMoreUpdated: false,
      };

      // Get local folder status
      try {
        // eslint-disable-next-line no-await-in-loop
        const folderStatusResponse = await performRequest('get', `/rest/db/status?folder=${encodeURIComponent(folderId)}`);
        if (folderStatusResponse?.status === 'success') {
          const status = folderStatusResponse.data;
          const globalBytes = status.globalBytes || 0;
          const inSyncBytes = status.inSyncBytes || 0;
          const syncPercentage = globalBytes > 0 ? (inSyncBytes / globalBytes) * 100 : 100;

          folderDiagnostic.localStatus = {
            globalBytes,
            inSyncBytes,
            needBytes: status.needBytes || 0,
            needFiles: status.needFiles || 0,
            syncPercentage: Math.round(syncPercentage * 100) / 100,
            state: status.state || 'unknown',
            errors: status.errors || 0,
            pullErrors: status.pullErrors || 0,
            globalFiles: status.globalFiles || 0,
            localFiles: status.localFiles || 0,
            outOfSyncFiles: (status.globalFiles || 0) - (status.localFiles || 0),
          };

          // Check if local is not fully synced
          if (syncPercentage < 100 && globalBytes > 0) {
            folderDiagnostic.issues.push({
              type: 'incomplete_sync',
              message: `Local is ${syncPercentage.toFixed(2)}% synced (missing ${status.needBytes} bytes, ${status.needFiles} files)`,
            });
          }
        }
      } catch (err) {
        folderDiagnostic.issues.push({
          type: 'status_error',
          message: `Cannot get local status: ${err.message}`,
        });
      }

      // Check each device's completion for this folder
      const folderDevices = folder.devices || [];
      let hasConnectedPeer = false;
      let anyPeerMoreUpdated = false;

      // eslint-disable-next-line no-restricted-syntax
      for (const folderDevice of folderDevices) {
        const deviceId = folderDevice.deviceID;
        if (deviceId === localDeviceId) {
          // eslint-disable-next-line no-continue
          continue;
        }

        const deviceInfo = deviceMap[deviceId] || { name: deviceId.substring(0, 7), connected: false };
        const peerStatus = {
          deviceId,
          deviceName: deviceInfo.name,
          connected: deviceInfo.connected,
          completion: null,
          needBytes: null,
          needItems: null,
          globalBytes: null,
        };

        if (deviceInfo.connected) {
          hasConnectedPeer = true;
          // Get what this peer needs FROM us (tells us if they're behind us)
          try {
            // eslint-disable-next-line no-await-in-loop
            const completionResponse = await performRequest('get', `/rest/db/completion?folder=${encodeURIComponent(folderId)}&device=${encodeURIComponent(deviceId)}`);
            if (completionResponse?.status === 'success') {
              const comp = completionResponse.data;
              peerStatus.completion = comp.completion || 0;
              peerStatus.needBytes = comp.needBytes || 0;
              peerStatus.needItems = comp.needItems || 0;
              peerStatus.globalBytes = comp.globalBytes || 0;

              // If peer completion is 100%, they have all our data
              // But check if their globalBytes > our inSyncBytes to see if they have MORE
              if (folderDiagnostic.localStatus) {
                const localInSync = folderDiagnostic.localStatus.inSyncBytes;
                const peerGlobal = comp.globalBytes || 0;

                // Peer has more data if their global is larger than what we have synced
                if (peerGlobal > localInSync && folderDiagnostic.localStatus.syncPercentage < 100) {
                  peerStatus.hasMoreData = true;
                  anyPeerMoreUpdated = true;
                } else {
                  peerStatus.hasMoreData = false;
                }
              }
            }
          } catch (err) {
            peerStatus.error = err.message;
          }
        } else {
          peerStatus.error = 'Device disconnected';
        }

        folderDiagnostic.peerStatuses.push(peerStatus);
      }

      // Determine if folder can sync
      if (folderDevices.length <= 1) {
        // Only local device
        folderDiagnostic.canSync = true; // No peers to sync with
        folderDiagnostic.issues.push({
          type: 'no_peers',
          message: 'No remote peers configured for this folder',
        });
      } else if (!hasConnectedPeer) {
        folderDiagnostic.canSync = false;
        folderDiagnostic.issues.push({
          type: 'no_connection',
          message: 'Cannot sync: All peers are disconnected',
        });
        diagnostics.summary.cannotSyncFolders.push(folderId);
        diagnostics.summary.foldersWithIssues += 1;
      } else if (anyPeerMoreUpdated && folderDiagnostic.localStatus?.syncPercentage < 100) {
        folderDiagnostic.peersAreMoreUpdated = true;
        folderDiagnostic.issues.push({
          type: 'peers_more_updated',
          message: 'Connected peers have more updated data than local instance',
        });
        diagnostics.summary.peersMoreUpdated.push(folderId);
        diagnostics.summary.foldersWithIssues += 1;
      }

      diagnostics.folders[folderId] = folderDiagnostic;
    }

    // Generate overall issues and recommendations
    if (diagnostics.summary.disconnectedPeers.length > 0) {
      diagnostics.issues.push({
        severity: 'warning',
        message: `${diagnostics.summary.disconnectedPeers.length} peer(s) disconnected`,
        details: diagnostics.summary.disconnectedPeers.map((id) => deviceMap[id]?.name || id.substring(0, 7)),
      });
      diagnostics.recommendations.push('Check network connectivity to disconnected peers');
    }

    if (diagnostics.summary.cannotSyncFolders.length > 0) {
      diagnostics.issues.push({
        severity: 'critical',
        message: `${diagnostics.summary.cannotSyncFolders.length} folder(s) cannot sync with any peer`,
        details: diagnostics.summary.cannotSyncFolders,
      });
      diagnostics.recommendations.push('Ensure at least one peer is connected for each folder');
    }

    if (diagnostics.summary.peersMoreUpdated.length > 0) {
      diagnostics.issues.push({
        severity: 'warning',
        message: `${diagnostics.summary.peersMoreUpdated.length} folder(s) have peers with more updated data`,
        details: diagnostics.summary.peersMoreUpdated,
      });
      diagnostics.recommendations.push('Check for sync conflicts or network issues preventing data reception');
    }

    if (diagnostics.summary.connectedPeers.length === 0 && diagnostics.summary.totalFolders > 0) {
      diagnostics.issues.push({
        severity: 'critical',
        message: 'No peers connected - instance is isolated',
        details: [],
      });
      diagnostics.recommendations.push('Check firewall settings and network configuration');
    }

    return diagnostics;
  } catch (error) {
    log.error(`getPeerSyncDiagnostics error: ${error.message}`);
    throw error;
  }
}

/**
 * API endpoint for peer sync diagnostics
 * @param {object} req Request
 * @param {object} res Response
 * @returns {object} Peer sync diagnostics
 */
async function getPeerSyncDiagnosticsApi(req, res) {
  try {
    const authorized = await verificationHelper.verifyPrivilege(Privilege.FLUX_TEAM, authOf(req));
    let response = null;
    if (authorized === true) {
      const diagnostics = await getPeerSyncDiagnostics();
      response = messageHelper.createDataMessage(diagnostics);
    } else {
      response = messageHelper.errUnauthorizedMessage();
    }
    return res.json(response);
  } catch (error) {
    log.error(error);
    const errorResponse = messageHelper.createErrorMessage(error.message, error.name, error.code);
    return res.json(errorResponse);
  }
}

/**
 * Test helper: forgets every identity request, replacement and check.
 */
function resetIdentityState() {
  identityRegenerationReason = null;
  lastIdentityRegenerationAt = null;
  identityRecordChecked = false;
  lastIdentityFailure = null;
  generatedByThisProcess = false;
}

module.exports = {
  startSyncthingSentinel,
  stopSyncthingSentinel,
  requestIdentityRegeneration,
  regenerateIdentity,
  checkIdentityRecord,
  identityGeneratedOnThisNode,
  recordIdentityGeneration,
  resetIdentityState,
  getDeviceId,
  getSystemStatus,
  getDeviceIdApi,
  probeSyncthing,
  refreshSyncthingHealth,
  heldDeviceId,
  supervisesSyncthing,
  ownsSyncthing,
  getMeta,
  getHealth,
  systemPause,
  systemRestart,
  systemResume,
  systemVersion,
  systemPing,
  syncthingController,
  // CONFIG
  getConfig,
  getConfigFolders,
  getConfigDevices,
  // Cluster
  // Folder
  getFolderIdErrors,
  // DATABASE ENDPOINTS
  getDbCompletion,
  getFolderIgnores,
  setFolderIgnores,
  getDbStatus,
  getDbStatusInFileBytes,
  nonFileEntryBytes,
  nonFileEntryBytesForVersion,
  refetchesDroppedDevices,
  refetchesDroppedDevicesForVersion,
  statusInFileBytes,
  getDbFile,
  getDbLocalChanged,
  getDbRemoteNeed,
  eachDbLocalChanged,
  dbRevert,
  connectedDeviceIds,
  drainFoldersToPeers,
  getDeviceStats,
  scanFolder,
  // EVENTS
  getEvents,
  // MISC
  // DEBUG
  // helpers
  adjustConfigFolders,
  adjustConfigDevices,
  // status
  isRunning,
  onListenerStateKnown,
  SYNCTHING_LISTENER,
  healthState,
  syncthingHomeDir,
  SYNCTHING_HEALTH,
  noteMeasurementStarted,
  // testing exports
  getAxiosCache,
  configureDirectories,
  installSyncthingIdempotently,
  setSyncthingRunningState,
  setSyncthingUnmeasured,
  setNumericIdTablesChecked,
  setOwnersByNumberAnnounced,
  setListenerState,
  noteListenerState,
  resetDeviceIdCache,
  adjustSyncthing,
  getConfigFile,
  runSyncthingSentinel,
  stopSyncthing,
  // METRICS AND MONITORING
  getSyncthingMetrics,
  getSyncthingHealthSummary,
  getSyncthingMetricsHistory,
  collectSyncthingMetrics,
  startMetricsCollection,
  stopMetricsCollection,
  // PEER SYNC DIAGNOSTICS
  getPeerSyncDiagnostics,
  getPeerSyncDiagnosticsApi,
};
