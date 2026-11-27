const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * What fluxd publishes about itself, and the login it writes.
 *
 * A fluxd that publishes itself writes fluxd.json at each start and removes it
 * when it stops: among its members the port its RPC server binds, and under
 * `dirs` where it writes its RPC cookie, its debug log and its chain. FluxOS
 * reaches such a fluxd through them; what a fluxd does not publish is read from
 * flux.conf.
 */

// {address, pid, rpcport, dirs: {rpccookie, debuglog, chain, ...}}
const FLUXD_FILE = '/run/fluxd/fluxd.json';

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
 * fluxd.json as fluxd wrote it.
 * @param {string} file
 * @returns {Promise<object|null>} Null while fluxd publishes nothing: it is not
 *   running, or does not publish itself.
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
 * @returns {Promise<{rpcport: number|null, rpccookie: string|null}|null>} Null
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
  return {
    rpcport: port ?? null,
    rpccookie: typeof cookie === 'string' && cookie ? cookie : null,
  };
}

/**
 * Where fluxd keeps its debug log and its chain (blocks, chainstate,
 * determ_zelnodes) on its network, as fluxd publishes them.
 * @param {string} file
 * @returns {Promise<{debuglog: string, chain: string}|null>} Null while fluxd
 *   publishes none: it is not running, or is older than the field.
 */
async function readFluxdDirs(file = FLUXD_FILE) {
  const dirs = (await readFluxdFile(file))?.dirs;
  if (dirs === undefined) return null;
  const { debuglog, chain } = dirs ?? {};
  const usable = [debuglog, chain].every((value) => typeof value === 'string' && path.isAbsolute(value));
  if (!usable) throw new Error(`${file} names no usable dirs: ${JSON.stringify(dirs)}`);
  return { debuglog, chain };
}

module.exports = {
  FLUXD_FILE,
  parseCookie,
  readFluxdDirs,
  readPublished,
  readRpcCookie,
};
