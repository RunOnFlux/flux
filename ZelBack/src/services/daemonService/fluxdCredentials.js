const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');

/**
 * How FluxOS reaches fluxd, and where the node key comes from.
 *
 * On an ArcaneOS image whose fluxos.service passes the node key as the systemd
 * credential `node-key`, FluxOS never opens flux.conf: it reaches fluxd on the
 * RPC port fluxd publishes in fluxd.json, logs in with the cookie fluxd writes
 * at each start, takes the node key from the credential, and asks fluxd for its
 * indexes and ZMQ notifications. Everywhere else - legacy nodes and earlier
 * ArcaneOS images - flux.conf holds all of it.
 */

const NODE_KEY_CREDENTIAL = 'node-key';
const RPC_COOKIE_FILE = '/run/fluxd/rpc.cookie';
// fluxd's published facts, {address, pid, rpcport}: written at its start,
// removed when it stops.
const FLUXD_FILE = '/run/fluxd/fluxd.json';
// Where fluxd keeps each class of file, written at each start and kept when it
// stops. Absent on a node whose fluxd predates it or whose unit does not name it.
const FLUXD_DIRS_FILE = '/var/lib/fluxd/dirs.json';

/**
 * The node key systemd passes as a credential.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string|null>} The key, or null when the unit passes none.
 */
async function readNodeKeyCredential(env = process.env) {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) return null;
  const file = path.join(dir, NODE_KEY_CREDENTIAL);
  let key;
  try {
    key = (await fs.readFile(file, 'utf8')).trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`the ${NODE_KEY_CREDENTIAL} credential ${file} cannot be read: ${error.message}`);
  }
  if (!key) throw new Error(`the ${NODE_KEY_CREDENTIAL} credential ${file} is empty`);
  return key;
}

let nodeKeyLoad = null;

/**
 * The node key credential, read once per process: systemd fixes the credentials
 * when the service starts. apiServer.initiate awaits it before anything else
 * starts and stops FluxOS when the credential exists but cannot be used, so every
 * later caller gets the key, or null for a unit that passes none.
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string|null>}
 */
function loadNodeKey(env = process.env) {
  if (!nodeKeyLoad) nodeKeyLoad = readNodeKeyCredential(env);
  return nodeKeyLoad;
}

/**
 * Splits a cookie, `user:password`, at its first colon.
 * @param {string} text
 * @returns {{username: string, password: string}|null}
 */
function parseCookie(text) {
  const line = text.split('\n', 1)[0].trim();
  const colon = line.indexOf(':');
  if (colon <= 0 || colon === line.length - 1) return null;
  return { username: line.slice(0, colon), password: line.slice(colon + 1) };
}

/**
 * The RPC login fluxd wrote at its last start.
 * @param {string} file
 * @returns {Promise<{username: string, password: string}|null>} Null while fluxd
 *   has written none, which is while it is not running.
 */
async function readRpcCookie(file = RPC_COOKIE_FILE) {
  const text = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return text === null ? null : parseCookie(text);
}

/**
 * A JSON file fluxd publishes.
 * @param {string} file
 * @returns {Promise<object|null>} Null when the file does not exist.
 */
async function readPublished(file) {
  const text = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw new Error(`${file} cannot be read: ${error.message}`);
  });
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error.message}`);
  }
}

/**
 * The port fluxd's RPC server binds, as fluxd publishes it.
 * @param {string} file
 * @returns {Promise<number|null>} Null while fluxd publishes none: it is not
 *   running, or is older than the field.
 */
async function readFluxdRpcPort(file = FLUXD_FILE) {
  const port = (await readPublished(file))?.rpcport;
  if (port === undefined) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${file} names no usable rpcport: ${JSON.stringify(port)}`);
  return port;
}

/**
 * Where fluxd keeps its debug log and its chain (blocks, chainstate,
 * determ_zelnodes) on its network, whether or not it is running, and who fluxd
 * is: the owner of the file. Only fluxd's own files are served from it, so the
 * file must be fluxd's alone: not a link, not root's, written by no one else.
 * @param {string} file
 * @returns {Promise<{debuglog: string, chain: string, owner: number}|null>} Null
 *   when fluxd publishes none, which means the unsorted layout.
 */
async function readFluxdDirs(file = FLUXD_DIRS_FILE) {
  let handle;
  try {
    // O_NONBLOCK: a FIFO opens at once, to be refused below rather than wait for a writer.
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw new Error(`${file} is a link, not fluxd's file`);
    throw new Error(`${file} cannot be read: ${error.message}`);
  }
  let stats;
  let text;
  try {
    stats = await handle.stat();
    if (stats.isFile()) text = await handle.readFile('utf8');
  } catch (error) {
    throw new Error(`${file} cannot be read: ${error.message}`);
  } finally {
    await handle.close();
  }
  if (!stats.isFile()) throw new Error(`${file} is not a file`);
  if (stats.uid === 0) throw new Error(`${file} is root's, not fluxd's`);
  // eslint-disable-next-line no-bitwise
  if (stats.mode & 0o022) throw new Error(`${file} can be written by others than its owner`);
  let dirs;
  try {
    dirs = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error.message}`);
  }
  const { debuglog, chain } = dirs ?? {};
  const usable = [debuglog, chain].every((value) => typeof value === 'string' && path.isAbsolute(value));
  if (!usable) throw new Error(`${file} names no usable dirs: ${JSON.stringify(dirs)}`);
  return { debuglog, chain, owner: stats.uid };
}

module.exports = {
  FLUXD_DIRS_FILE,
  FLUXD_FILE,
  NODE_KEY_CREDENTIAL,
  loadNodeKey,
  RPC_COOKIE_FILE,
  parseCookie,
  readFluxdDirs,
  readFluxdRpcPort,
  readNodeKeyCredential,
  readRpcCookie,
};
