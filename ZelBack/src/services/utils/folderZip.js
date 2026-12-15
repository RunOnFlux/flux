const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');

const log = require('../../lib/log');
const { isValidPathComponent } = require('./pathSecurity');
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

/**
 * Every entry under a folder, each directory before what it holds. Names are
 * read as bytes, so that one that is not UTF-8 still opens.
 * @param {Buffer} folder
 * @param {import('node:fs').Dirent[]} entries what the folder holds.
 * @param {string} prefix the folder's name inside the zip, empty or ending in a slash.
 * @param {(name: string) => boolean} keep
 * @returns {AsyncGenerator<{file: Buffer, name: string, stats: import('node:fs').Stats}>}
 */
async function* entriesUnder(folder, entries, prefix, keep) {
  for (const entry of entries) {
    const file = Buffer.concat([folder, Buffer.from('/'), entry.name]);
    const name = `${prefix}${entry.name}`;
    const kept = keep(name) && handled(entry.name.toString(), file);
    // eslint-disable-next-line no-await-in-loop
    const stats = kept ? await unlessChanged(fs.lstat(file)) : null;
    if (stats) yield { file, name, stats };
    if (stats?.isDirectory()) {
      // eslint-disable-next-line no-await-in-loop
      const held = await unlessChanged(list(file));
      if (held) yield* entriesUnder(file, held, `${name}/`, keep);
    }
  }
}

function list(folder) {
  return fs.readdir(folder, { withFileTypes: true, encoding: 'buffer' });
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

async function* linkEntry(zip, file, name, stats) {
  const target = await unlessChanged(fs.readlink(file));
  if (target === null) return;
  const from = path.dirname(file.toString());
  yield* storedEntry(zip, name, 'symlink', stats, Buffer.from(path.relative(from, path.resolve(from, target))));
}

async function* zipOf(folder, keep) {
  const zip = new ZipWriter();
  const root = Buffer.from(folder);
  const held = await list(root).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for await (const { file, name, stats } of entriesUnder(root, held, '', keep)) {
    if (stats.isFile()) yield* fileEntry(zip, file, name);
    else if (stats.isSymbolicLink()) yield* linkEntry(zip, file, name, stats);
    else if (stats.isDirectory()) yield* storedEntry(zip, name, 'directory', stats, Buffer.alloc(0));
    else log.warn(`Folder zip leaves out ${file}: not a file, a directory or a link`);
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
 * @param {string} folder
 * @param {(name: string) => boolean} [keep] given a name inside the zip.
 * @returns {import('node:stream').Readable}
 */
function zipFolder(folder, keep = () => true) {
  return Readable.from(zipOf(folder, keep), { objectMode: false });
}

module.exports = { zipFolder };
