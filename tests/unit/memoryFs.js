const path = require('path');

// A filesystem held in memory, for a module that takes its filesystem as an
// option: the subset of node's fs a test builds a tree with (the *Sync calls)
// and of fs.promises a module reads and writes it through (`promises`), with
// node's ENOENT and EEXIST errors. Nothing touches the disk, so a test that
// reads and writes many files takes no longer on a loaded host.

function fsError(code, syscall, file) {
  const messages = { ENOENT: 'no such file or directory', EEXIST: 'file already exists', ENOTDIR: 'not a directory' };
  const error = new Error(`${code}: ${messages[code]}, ${syscall} '${file}'`);
  error.code = code;
  error.syscall = syscall;
  error.path = file;
  return error;
}

function memoryFs() {
  const files = new Map(); // absolute path -> text
  const dirs = new Set(['/']);
  let made = 0;

  const resolve = (file) => path.resolve(String(file));
  const childrenOf = (dir) => {
    const prefix = dir === '/' ? '/' : `${dir}/`;
    return [...files.keys(), ...dirs].filter((entry) => entry !== dir && entry.startsWith(prefix)
      && !entry.slice(prefix.length).includes('/'));
  };

  function mkdirSync(dir, { recursive = false } = {}) {
    const target = resolve(dir);
    if (files.has(target)) throw fsError('EEXIST', 'mkdir', target);
    if (dirs.has(target)) {
      if (recursive) return;
      throw fsError('EEXIST', 'mkdir', target);
    }
    const parent = path.dirname(target);
    if (!dirs.has(parent)) {
      if (!recursive) throw fsError('ENOENT', 'mkdir', target);
      mkdirSync(parent, { recursive: true });
    }
    dirs.add(target);
  }

  function writeFileSync(file, data) {
    const target = resolve(file);
    if (!dirs.has(path.dirname(target))) throw fsError('ENOENT', 'open', target);
    if (dirs.has(target)) throw fsError('EEXIST', 'open', target);
    files.set(target, String(data));
  }

  function readFileSync(file) {
    const target = resolve(file);
    if (!files.has(target)) throw fsError('ENOENT', 'open', target);
    return files.get(target);
  }

  function rmSync(entry, { recursive = false, force = false } = {}) {
    const target = resolve(entry);
    if (files.delete(target)) return;
    if (!dirs.has(target)) {
      if (force) return;
      throw fsError('ENOENT', 'rm', target);
    }
    if (childrenOf(target).length && !recursive) throw fsError('ENOTDIR', 'rm', target);
    const prefix = `${target}/`;
    [...files.keys()].filter((file) => file.startsWith(prefix)).forEach((file) => files.delete(file));
    [...dirs].filter((dir) => dir.startsWith(prefix)).forEach((dir) => dirs.delete(dir));
    dirs.delete(target);
  }

  function readdirSync(dir) {
    const target = resolve(dir);
    if (!dirs.has(target)) throw fsError(files.has(target) ? 'ENOTDIR' : 'ENOENT', 'scandir', target);
    return childrenOf(target).map((entry) => path.basename(entry)).sort();
  }

  function renameSync(from, to) {
    const source = resolve(from);
    const target = resolve(to);
    if (!files.has(source)) throw fsError('ENOENT', 'rename', source);
    if (!dirs.has(path.dirname(target))) throw fsError('ENOENT', 'rename', target);
    files.set(target, files.get(source));
    files.delete(source);
  }

  return {
    mkdtempSync(prefix) {
      made += 1;
      const dir = resolve(`${prefix}${made}`);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    mkdirSync,
    writeFileSync,
    readFileSync,
    rmSync,
    readdirSync,
    existsSync: (entry) => files.has(resolve(entry)) || dirs.has(resolve(entry)),
    // A link is kept as a file holding its target: nothing here follows one.
    symlinkSync: (target, file) => writeFileSync(file, target),
    promises: {
      readFile: async (file) => readFileSync(file),
      readdir: async (dir) => readdirSync(dir),
      mkdir: async (dir, options) => { mkdirSync(dir, options); },
      writeFile: async (file, data) => { writeFileSync(file, data); },
      rename: async (from, to) => { renameSync(from, to); },
    },
  };
}

module.exports = { memoryFs };
