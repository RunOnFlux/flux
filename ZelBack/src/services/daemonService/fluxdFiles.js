const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { Header } = require('tar/header');

const log = require('../../lib/log');

/**
 * Serving fluxd's files. FluxOS may read what fluxd may not, so a file is judged
 * on the descriptor it is then read from, never on a name opened again.
 */

const BLOCK = 512;
const CHUNK = 1024 * 1024;

/**
 * Opens a file and keeps it only when what was opened is a regular file owned by
 * fluxd.
 * @param {string} file
 * @param {number|null} fluxdUid fluxd's uid; null where fluxd publishes none,
 *   which checks only that it is a regular file.
 * @returns {Promise<{handle: import('node:fs/promises').FileHandle, stats: import('node:fs').Stats}>}
 * @throws {Error} saying why it is refused.
 */
async function openFluxdFile(file, fluxdUid) {
  let handle;
  try {
    // O_NONBLOCK: a FIFO opens at once, to be refused below rather than wait for a writer.
    handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    throw new Error(`fluxd's ${file} cannot be read: ${error.message}`);
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error(`fluxd's ${file} is not a file`);
    if (fluxdUid !== null && stats.uid !== fluxdUid) throw new Error(`fluxd's ${file} is not fluxd's: it belongs to uid ${stats.uid}`);
    return { handle, stats };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * The last lines of an open file, as `tail -n` prints them.
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {number} size bytes of the file to consider, from its start.
 * @param {number} count
 * @returns {Promise<string>}
 */
async function lastLines(handle, size, count) {
  const chunks = [];
  let newlines = 0;
  let position = size;
  // One newline more than the lines wanted marks where the first of them starts.
  while (position > 0 && newlines <= count) {
    const length = Math.min(64 * 1024, position);
    position -= length;
    const chunk = Buffer.alloc(length);
    // eslint-disable-next-line no-await-in-loop
    const { bytesRead } = await handle.read(chunk, 0, length, position);
    const read = chunk.subarray(0, bytesRead);
    for (let i = 0; i < read.length; i += 1) if (read[i] === 0x0a) newlines += 1;
    chunks.unshift(read);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const ended = text.endsWith('\n');
  const lines = (ended ? text.slice(0, -1) : text).split('\n').slice(-count);
  return text ? lines.join('\n') + (ended ? '\n' : '') : '';
}

/**
 * The tar header of one entry.
 * @param {string} name path inside the archive.
 * @param {import('node:fs').Stats} stats
 * @param {'File'|'Directory'} type
 * @returns {Buffer}
 */
function header(name, stats, type) {
  const block = Buffer.alloc(BLOCK);
  const needsPax = new Header({
    path: type === 'Directory' ? `${name}/` : name,
    mode: stats.mode & 0o7777, // eslint-disable-line no-bitwise
    uid: stats.uid,
    gid: stats.gid,
    size: type === 'File' ? stats.size : 0,
    mtime: stats.mtime,
    type,
  }).encode(block, 0);
  if (needsPax) throw new Error(`${name} does not fit a tar header`);
  return block;
}

/**
 * The bytes of one open file, exactly `size` of them, padded to a whole block.
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {number} size
 * @param {string} name
 * @returns {AsyncGenerator<Buffer>}
 */
async function* fileBody(handle, size, name) {
  let position = 0;
  while (position < size) {
    const chunk = Buffer.alloc(Math.min(CHUNK, size - position));
    // eslint-disable-next-line no-await-in-loop
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) throw new Error(`${name} shrank while it was streamed`);
    position += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
  const pad = (BLOCK - (size % BLOCK)) % BLOCK;
  if (pad) yield Buffer.alloc(pad);
}

/**
 * The entries of one directory, in the archive, depth first.
 * @param {string} base
 * @param {string} name path inside the archive.
 * @param {number|null} fluxdUid
 * @returns {AsyncGenerator<Buffer>}
 */
async function* directoryEntries(base, name, fluxdUid) {
  const entries = await fs.readdir(path.join(base, name));
  for (const entry of entries) {
    const entryName = `${name}/${entry}`;
    const full = path.join(base, entryName);
    // eslint-disable-next-line no-await-in-loop
    const stats = await fs.lstat(full);
    if (stats.isDirectory()) {
      if (fluxdUid !== null && stats.uid !== fluxdUid) {
        log.warn(`Stream chain leaves out ${full}: it belongs to uid ${stats.uid}, not fluxd`);
      } else {
        yield header(entryName, stats, 'Directory');
        yield* directoryEntries(base, entryName, fluxdUid);
      }
    } else if (!stats.isFile()) {
      log.warn(`Stream chain leaves out ${full}: not a file or directory`);
    } else {
      let opened = null;
      try {
        // eslint-disable-next-line no-await-in-loop
        opened = await openFluxdFile(full, fluxdUid);
      } catch (error) {
        log.warn(`Stream chain leaves out ${full}: ${error.message}`);
      }
      if (opened) {
        try {
          yield header(entryName, opened.stats, 'File');
          yield* fileBody(opened.handle, opened.stats.size, full);
        } finally {
          // eslint-disable-next-line no-await-in-loop
          await opened.handle.close();
        }
      }
    }
  }
}

/**
 * A tar of `folders`, each file read from the descriptor that was checked. A
 * folder is a name under `base`, or `{ name, base }` for one kept elsewhere; it is
 * archived under its name either way. A link, or with `fluxdUid` an entry not
 * fluxd's, is left out and logged.
 * @param {string} base
 * @param {Array<string|{name: string, base: string}>} folders in archive order.
 * @param {number|null} fluxdUid
 * @returns {Readable}
 */
function chainTar(base, folders, fluxdUid) {
  async function* archive() {
    for (const folder of folders) {
      const name = typeof folder === 'string' ? folder : folder.name;
      const from = typeof folder === 'string' ? base : folder.base;
      // eslint-disable-next-line no-await-in-loop
      const stats = await fs.stat(path.join(from, name));
      yield header(name, stats, 'Directory');
      yield* directoryEntries(from, name, fluxdUid);
    }
    yield Buffer.alloc(BLOCK * 2);
  }
  return Readable.from(archive(), { objectMode: false });
}

module.exports = {
  chainTar,
  lastLines,
  openFluxdFile,
};
