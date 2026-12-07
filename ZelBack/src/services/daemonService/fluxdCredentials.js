const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');

/**
 * What fluxd publishes about itself, and the login it writes.
 *
 * A fluxd that publishes itself writes fluxd.json at each start and removes it
 * when it stops: among its members the port its RPC server binds, and under
 * `dirs` where it writes its RPC cookie and where it makes its RPC sockets.
 * FluxOS reaches such a fluxd through them; what a fluxd does not publish is
 * read from flux.conf. Where fluxd keeps its debug log and its chain is read
 * from dirs.json, which it keeps when it stops.
 */

// {address, pid, rpcport, dirs: {rpccookie, rpcsockets, debuglog, chain, ...}}
const FLUXD_FILE = '/run/fluxd/fluxd.json';
// Where fluxd keeps each class of file, written at each start and kept when it
// stops. Absent on a node whose fluxd predates it or whose unit does not name it.
const FLUXD_DIRS_FILE = '/var/lib/fluxd/dirs.json';
// The socket fluxd serves to FluxOS, in dirs.rpcsockets. Opening it is the
// login: nothing is sent on it to log in.
const FLUXOS_SOCKET = 'fluxos.sock';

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
async function readRpcCookie(file) {
  const text = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return text === null ? null : parseCookie(text);
}

/**
 * A JSON file fluxd publishes, as fluxd wrote it.
 * @param {string} file
 * @returns {Promise<object|null>} Null when the file does not exist.
 */
async function readFluxdFile(file) {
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
 * What fluxd publishes of how it is reached.
 * @param {string} file
 * @returns {Promise<{rpcport: number|null, rpccookie: string|null, rpcsockets: string|null}|null>} Null
 *   while fluxd publishes nothing: it is not running, or does not publish
 *   itself. A member is null where the file does not carry it.
 */
async function readPublished(file = FLUXD_FILE) {
  const published = await readFluxdFile(file);
  if (published === null) return null;
  const port = published?.rpcport;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`${file} names no usable rpcport: ${JSON.stringify(port)}`);
  }
  const cookie = published?.dirs?.rpccookie;
  const sockets = published?.dirs?.rpcsockets;
  return {
    rpcport: port ?? null,
    rpccookie: typeof cookie === 'string' && cookie ? cookie : null,
    rpcsockets: typeof sockets === 'string' && path.isAbsolute(sockets) ? sockets : null,
  };
}

/**
 * Where fluxd keeps its debug log and its chain on its network, whether or not it
 * is running, its data directory's layout, and who fluxd is: the owner of the
 * file. Only fluxd's own files are served from it, so the file must be fluxd's
 * alone: not a link, not root's, written by no one else.
 * @param {string} file
 * @returns {Promise<{debuglog: string, chain: string, layout: string, owner: number}|null>}
 *   Null when fluxd publishes none, which means the unsorted layout. On the sorted
 *   layout `chain` holds the chain and nothing else.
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
  const { debuglog, chain, layout } = dirs ?? {};
  const usable = [debuglog, chain].every((value) => typeof value === 'string' && path.isAbsolute(value));
  if (!usable) throw new Error(`${file} names no usable dirs: ${JSON.stringify(dirs)}`);
  return {
    debuglog, chain, layout: typeof layout === 'string' ? layout : 'unsorted', owner: stats.uid,
  };
}

/**
 * The socket fluxd serves to FluxOS, where fluxd publishes its sockets and this
 * process may open that one.
 * @param {{rpcsockets: string|null}|null} published What fluxd publishes now.
 * @returns {Promise<string|null>} Its path, or null: fluxd publishes no
 *   sockets, or the socket is not there or not this process's to open.
 */
async function fluxosSocket(published) {
  if (!published?.rpcsockets) return null;
  const socket = path.join(published.rpcsockets, FLUXOS_SOCKET);
  // eslint-disable-next-line no-bitwise
  const mine = await fs.access(socket, fsConstants.R_OK | fsConstants.W_OK).then(() => true, () => false);
  return mine ? socket : null;
}

module.exports = {
  FLUXD_DIRS_FILE,
  FLUXD_FILE,
  fluxosSocket,
  parseCookie,
  readFluxdDirs,
  readPublished,
  readRpcCookie,
};
