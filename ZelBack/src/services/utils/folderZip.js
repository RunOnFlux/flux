const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');

const log = require('../../lib/log');
const { isValidPathComponent, openDirectoryIn } = require('./pathSecurity');
const { ZipWriter, zipEntry } = require('./zipFormat');

// Never through a link, and never waiting for a pipe's writer, whatever took the
// file's place since it was looked at.
// eslint-disable-next-line no-bitwise
const READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

// An application goes on changing its volume while it is read.
const CHANGED = ['ENOENT', 'ENOTDIR', 'ELOOP', 'EINVAL'];

/**
 * Whether a name is one the file manager handles, the rule every other file
 * endpoint applies. One it does not is logged.
 */
function handled(component, file) {
  if (isValidPathComponent(component)) return true;
  log.warn(`Folder zip leaves out ${file}: not a name the file manager handles`);
  return false;
}

/** What a read of one entry gives, or null when the entry is no longer there. */
async function unlessChanged(read) {
  try {
    return await read;
  } catch (error) {
    if (CHANGED.includes(error.code)) return null;
    throw error;
  }
}

// A folder's own descriptor names what it holds, whatever is done to its path.
// eslint-disable-next-line no-bitwise
const FOLDER = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/**
 * Every entry under an open folder, each directory before what it holds. Each
 * folder on the way down is opened as an entry of the one above it and read
 * through its own descriptor, so a folder an application swaps for a link while
 * the walk is in it leads the walk nowhere: the open refuses the link, and what
 * was already open is still the folder it was. Names are read as bytes, so that
 * one that is not UTF-8 still opens.
 * @param {string|Buffer} folder the open folder, named by its descriptor.
 * @param {Buffer} shown the folder's path as the caller gave it, for the log and for a link's target.
 * @param {string} prefix the folder's name inside the zip, empty or ending in a slash.
 * @param {(name: string) => boolean} keep
 * @returns {AsyncGenerator<{file: Buffer, shown: Buffer, name: string, stats: import('node:fs').Stats}>}
 *   `file` names the entry for as long as the consumer holds this result.
 */
async function* entriesUnder(folder, shown, prefix, keep) {
  const entries = await unlessChanged(fs.readdir(folder, { withFileTypes: true, encoding: 'buffer' }));
  for (const entry of entries ?? []) {
    const file = Buffer.concat([Buffer.from(folder), Buffer.from('/'), entry.name]);
    const shownFile = Buffer.concat([shown, Buffer.from('/'), entry.name]);
    const name = `${prefix}${entry.name}`;
    const kept = keep(name) && handled(entry.name.toString(), shownFile);
    // eslint-disable-next-line no-await-in-loop
    const stats = kept ? await unlessChanged(fs.lstat(file)) : null;
    if (stats) yield { file, shown: shownFile, name, stats };
    if (stats?.isDirectory()) {
      // eslint-disable-next-line no-await-in-loop
      const held = await unlessChanged(fs.open(file, FOLDER));
      if (held) {
        try {
          yield* entriesUnder(`/proc/self/fd/${held.fd}`, shownFile, `${name}/`, keep);
        } finally {
          // eslint-disable-next-line no-await-in-loop
          await held.close();
        }
      }
    }
  }
}

// The fastest deflate: a zip is sent while it is made.
const DEFLATE = { level: zlib.constants.Z_BEST_SPEED };

/** A file's data, deflated, with its checksum and sizes counted on the entry. */
async function* deflated(zip, source, entry) {
  const deflate = zlib.createDeflateRaw(DEFLATE);
  source.on('data', (chunk) => {
    // eslint-disable-next-line no-param-reassign
    entry.crc = zlib.crc32(chunk, entry.crc);
    // eslint-disable-next-line no-param-reassign
    entry.size += chunk.length;
  });
  source.once('error', (error) => deflate.destroy(error));
  source.pipe(deflate);
  for await (const chunk of deflate) {
    // eslint-disable-next-line no-param-reassign
    entry.compressed += chunk.length;
    yield zip.out(chunk);
  }
}

async function* fileEntry(zip, file, name) {
  const handle = await unlessChanged(fs.open(file, READ));
  if (!handle) return;
  let source = null;
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return;
    const entry = zipEntry(name, 'file', stats);
    source = handle.createReadStream();
    yield zip.begin(entry);
    yield* deflated(zip, source, entry);
    yield zip.finish(entry);
  } finally {
    if (source) source.destroy();
    else await handle.close();
  }
}

function* storedEntry(zip, name, type, stats, content) {
  const entry = zipEntry(name, type, stats);
  entry.crc = zlib.crc32(content);
  entry.size = content.length;
  entry.compressed = content.length;
  yield zip.begin(entry);
  if (content.length) yield zip.out(content);
  zip.finish(entry);
}

async function* linkEntry(zip, file, shown, name, stats) {
  const target = await unlessChanged(fs.readlink(file));
  if (target === null) return;
  const from = path.dirname(shown.toString());
  yield* storedEntry(zip, name, 'symlink', stats, Buffer.from(path.relative(from, path.resolve(from, target))));
}

async function* zipOf(folder, containedIn, keep) {
  const zip = new ZipWriter();
  const root = await openDirectoryIn(folder, containedIn).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (root) {
    try {
      for await (const {
        file, shown, name, stats,
      } of entriesUnder(root.entries, Buffer.from(folder), '', keep)) {
        if (stats.isFile()) yield* fileEntry(zip, file, name);
        else if (stats.isSymbolicLink()) yield* linkEntry(zip, file, shown, name, stats);
        else if (stats.isDirectory()) yield* storedEntry(zip, name, 'directory', stats, Buffer.alloc(0));
        else log.warn(`Folder zip leaves out ${shown}: not a file, a directory or a link`);
      }
    } finally {
      await root.handle.close();
    }
  }
  yield* zip.end();
}

/**
 * A zip of what a folder holds, as a stream. It is made as it is read, so
 * it holds no more than the stream's buffer and its central directory; it
 * holds one file open at a time, and none once it is destroyed. A folder that
 * is not there gives an empty zip. It ends in an error when something in the
 * folder cannot be read. An entry that goes while the folder is read is left
 * out, and so is one that is not a file, a directory or a link, or whose name
 * the file manager does not handle, with everything under it; these are
 * logged. Every name kept is stored as it is.
 *
 * The folder is opened and the open is judged: it must really be `containedIn`
 * or inside it, and the stream ends in an error when it is not. Everything
 * below is read through the folder's own descriptor (entriesUnder).
 * @param {string} folder
 * @param {string} containedIn the directory the folder must really be inside.
 * @param {(name: string) => boolean} [keep] given a name inside the zip.
 * @returns {import('node:stream').Readable}
 */
function zipFolder(folder, containedIn, keep = () => true) {
  return Readable.from(zipOf(folder, containedIn, keep), { objectMode: false });
}

module.exports = { zipFolder };
