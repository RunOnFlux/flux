const fs = require('node:fs/promises');
const path = require('node:path');
const ZipStream = require('zip-stream').default;

const log = require('../../lib/log');

// Never through a link, and never waiting for a pipe's writer, whatever took the
// file's place since it was looked at.
// eslint-disable-next-line no-bitwise
const READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

// An application goes on changing its volume while it is read.
const CHANGED = ['ENOENT', 'ENOTDIR', 'ELOOP', 'EINVAL'];

// The zip writer reads a backslash as a separator and a leading `word:` as a
// Windows drive, and rewrites the name.
const REWRITTEN = /^\w+:|\\/;

/** Whether the zip holds a name as it is. One it would rewrite is logged. */
function heldAsNamed(name, file) {
  if (!REWRITTEN.test(name)) return true;
  log.warn(`Folder zip leaves out ${file}: the zip would hold it under another name`);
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
    const kept = keep(name) && heldAsNamed(name, file);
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

/**
 * A zip of what a folder holds, as a stream. It holds one file open at a time,
 * and none once it is destroyed. A folder that is not there gives an empty zip. It ends in an error when something in the
 * folder cannot be read. An entry that goes while the folder is read is left
 * out, and so is one that is not a file, a directory or a link, or whose name
 * the zip would change, and everything under it; these are logged.
 * @param {string} folder
 * @param {(name: string) => boolean} [keep] given a name inside the zip.
 * @returns {import('node:stream').Readable}
 */
function zipFolder(folder, keep = () => true) {
  const zip = new ZipStream();
  const closed = new AbortController();
  zip.once('close', () => closed.abort());

  const add = (content, { stats, ...data }) => new Promise((resolve, reject) => {
    const stop = () => reject(closed.signal.reason);
    closed.signal.addEventListener('abort', stop, { once: true });
    // eslint-disable-next-line no-bitwise
    zip.entry(content, { ...data, mode: stats.mode & 0o7777, date: stats.mtime }, (error) => {
      closed.signal.removeEventListener('abort', stop);
      if (error) reject(error); else resolve();
    });
  });

  const addFile = async (file, name) => {
    const handle = await unlessChanged(fs.open(file, READ));
    if (!handle) return;
    let source = null;
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return;
      source = handle.createReadStream();
      source.once('error', (error) => zip.destroy(error));
      await add(source, { name, stats });
    } finally {
      if (source) source.destroy();
      else await handle.close();
    }
  };

  const addLink = async (file, name, stats) => {
    const target = await unlessChanged(fs.readlink(file));
    if (target === null) return;
    const from = path.dirname(file.toString());
    await add(Buffer.alloc(0), {
      name, type: 'symlink', linkname: path.relative(from, path.resolve(from, target)), stats,
    });
  };

  const fill = async () => {
    const root = Buffer.from(folder);
    const held = await list(root).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for await (const { file, name, stats } of entriesUnder(root, held, '', keep)) {
      if (stats.isFile()) await addFile(file, name);
      else if (stats.isSymbolicLink()) await addLink(file, name, stats);
      else if (stats.isDirectory()) await add(Buffer.alloc(0), { name: `${name}/`, type: 'directory', stats });
      else log.warn(`Folder zip leaves out ${file}: not a file, a directory or a link`);
    }
    await zip.finalize();
  };
  fill().catch((error) => zip.destroy(error));

  return zip;
}

module.exports = { zipFolder };
