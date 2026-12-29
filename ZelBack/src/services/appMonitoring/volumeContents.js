// What a volume holds, as a walk of its directory finds it: with no syncthing and no
// database asked, so it can be answered of a volume wherever it is mounted and
// whatever state its folder is in.
const fs = require('node:fs');
const path = require('node:path');
const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');
const {
  isSyncedRootName, isSyncthingTemporaryName, SYNCTHING_TEMPORARY_PREFIXES, FILE_MOUNTS_FOLDER,
} = require('../appSystem/volumeReservedNames');

/**
 * Counts regular files under a directory (recursive, early exit at `limit`),
 * optionally skipping file names and directory subtrees. Pure fs - no child
 * process, no shell, and immune to the output-buffer truncation a
 * `find | wc` pipeline hits on huge trees (where a truncated listing could
 * make a safety guard misread a populated folder as empty).
 * `excludeRoot` is asked about entries of the scan root ONLY, which is what an
 * exclusion derived from a syncthing ignore line means: those lines are anchored to
 * the folder root, so a name repeated deeper in the owner's own tree is their data
 * and is counted.
 *
 * A directory this process was not shown is reported, not counted as empty. The two
 * ways a read fails are different facts: ENOENT is the entry being gone, which is an
 * answer about the disk and happens normally when something is removed mid-walk,
 * while a refusal or an I/O error says only that this process could not look. A
 * volume holds what the app's container wrote, under whatever ownership and mode that
 * container chose, and FluxOS is root on Arcane and the operator's user elsewhere - so
 * a caller deciding on a count of zero has to be able to tell the two apart.
 *
 * @param {string} dirPath - Directory to scan
 * @param {number} limit - Stop counting once this many entries are found
 * @param {{excludeNames?: string[], excludeDirs?: string[],
 *   excludeRoot?: (name: string) => boolean, countDirs?: boolean, bytesOnly?: boolean,
 *   fileMountNames?: string[]|null, syncedOnly?: boolean}} options
 *   Skips, whether a (non-excluded) directory counts as content in its own right rather
 *   than only as a subtree to descend into, whether only a file with bytes counts,
 *   at any depth, with a file that cannot be stat'd counting as one, and which names are
 *   file mounts': an empty file at the root or in its file-mounts folder is the node's
 *   when it has one of these names, and whatever its name when they are null. With
 *   `syncedOnly`, the temporary file of a pull counts at no depth: no index lists it.
 * @returns {Promise<{count: number, unreadable: string[]}>} Entries found (capped at
 *   limit), and the absolute paths of the directories that could not be read
 */
async function countFilesUpTo(dirPath, limit, {
  excludeNames = [], excludeDirs = [], excludeRoot = null, countDirs = false, bytesOnly = false, fileMountNames = null, syncedOnly = false,
} = {}) {
  // A file that cannot be stat'd is not shown to hold anything. It counts as empty
  // rather than as content, so a read this process is refused cannot be what keeps a
  // wiped volume looking occupied; the unreadable list above is what carries that case.
  const hasBytes = async (filePath) => fs.promises.stat(filePath)
    .then((stats) => stats.size > 0)
    .catch(() => bytesOnly);
  let count = 0;
  const unreadable = [];
  const pending = [{ dir: dirPath, isRoot: true }];
  while (pending.length > 0 && count < limit) {
    const current = pending.pop();
    let entries;
    try {
      // eslint-disable-next-line no-await-in-loop
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') unreadable.push(current.dir);
      // eslint-disable-next-line no-continue
      continue;
    }
    // eslint-disable-next-line no-restricted-syntax
    for (const entry of entries) {
      if (current.isRoot && excludeRoot && excludeRoot(entry.name)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      if (entry.isDirectory()) {
        if (excludeDirs.includes(entry.name)) {
          // eslint-disable-next-line no-continue
          continue;
        }
        // A synced folder can legitimately hold nothing but empty directories:
        // syncthing indexes each directory entry (so globalBytes > 0) while the
        // tree contains no regular file. When asked, count the directory itself
        // as content so an all-directory folder is not misread as empty - the
        // real 2026-07-04 phantom_index_empty_disk false positive.
        if (countDirs) {
          count += 1;
          if (count >= limit) break;
        }
        pending.push({ dir: path.join(current.dir, entry.name), isRoot: false, holdsFileMounts: current.isRoot && entry.name === FILE_MOUNTS_FOLDER });
      } else if (entry.isFile() && !excludeNames.includes(entry.name) && !(syncedOnly && isSyncthingTemporaryName(entry.name))) {
        // A FILE MOUNT'S EMPTY FILE IS THE NODE'S. An f: mount is a single file bound
        // into the container, and docker creates a DIRECTORY where a bind source is
        // missing - so FluxOS makes the file itself when it builds the volume,
        // zero-length, at the root and in the root's file-mounts folder, and a wipe
        // leaves it there. Which names those are is the specification's to say
        // (fileMountNames). To a caller that names none, no empty file in those two
        // places is evidence of the bytes an index claims.
        //
        // Those two places only, like every other exclusion here. Deeper down the entry
        // is inside the owner's own tree, where an empty file is theirs and a payload of
        // them is a payload; skipping those would read a volume of empty files as a wiped one.
        const mayBeTheNodes = (current.isRoot || current.holdsFileMounts) && (!fileMountNames || fileMountNames.includes(entry.name));
        // eslint-disable-next-line no-await-in-loop
        if ((mayBeTheNodes || bytesOnly) && !(await hasBytes(path.join(current.dir, entry.name)))) {
          // eslint-disable-next-line no-continue
          continue;
        }
        count += 1;
        if (count >= limit) break;
      }
    }
  }
  return { count, unreadable };
}

/**
 * Check if a directory has actual content (not just an empty mount point)
 * @param {string} dirPath - Directory path to check
 * @returns {Promise<{hasContent: boolean, fileCount: number}>} Content status
 */
async function checkDirectoryHasContent(dirPath) {
  const { count } = await countFilesUpTo(dirPath, 100);
  return {
    hasContent: count > 0,
    fileCount: count,
  };
}

const PrivilegedProbe = Object.freeze({
  FOUND: 'found',
  NONE: 'none',
  UNKNOWN: 'unknown',
});

// A find over a subtree holding nothing walks all of it, and the monitor pass it runs
// in has a folder loop behind it.
const PRIVILEGED_PROBE_TIMEOUT_MS = 10_000;
// One volume has one primary mount and a handful of m: directories. A bound keeps a
// volume carrying more than that from turning one safety check into a fork storm.
const PRIVILEGED_PROBE_LIMIT = 8;

/**
 * Whether a subtree the walk was refused holds content, asked of root.
 *
 * Syncthing runs as root on every node and indexes the whole volume; FluxOS is root on
 * Arcane and the operator's user elsewhere. A check that reads the index against this
 * process's own view of the disk is comparing two different sets of eyes, and the
 * difference is entirely what the app's container chose to make readable - postgres
 * holds PGDATA at 0700 and refuses to start otherwise, on every start, so widening it
 * is not available. Root is the view syncthing already has.
 *
 * The privileged side is asked ONE BIT, so it never decides what counts as the owner's
 * data: isSyncedPayloadName has already been applied at the volume root, which is where
 * each of those exclusions is anchored, so every path reaching here is inside the
 * payload scope by construction and the rule stays stated once. `countDirs` carries the
 * caller's notion of content unchanged, because a folder whose payload is empty
 * directories holds none of the regular files the other reading asks for.
 *
 * The verdict is the exit status, never stderr: find renders its errors in the node's
 * locale. Exit 0 naming a path is content, exit 0 naming nothing is a subtree that holds
 * none, and a non-zero exit is a subtree nothing on this node could read.
 *
 * @param {string} dirPath - absolute path to a directory inside the payload scope.
 *   find reads a leading dash as an option and an app names the directories on its own
 *   volume, so a relative path is refused rather than passed on
 * @param {boolean} countDirs - whether an entry of any type is content, as against a
 *   regular file only
 * @returns {Promise<'found'|'none'|'unknown'>}
 */
async function privilegedSubtreeHoldsContent(dirPath, countDirs, bytesOnly = false) {
  if (!path.isAbsolute(dirPath)) return PrivilegedProbe.UNKNOWN;
  const notTemporary = SYNCTHING_TEMPORARY_PREFIXES.flatMap((prefix) => ['!', '-name', `${prefix}*`]);
  const files = ['-type', 'f', ...(bytesOnly ? ['-size', '+0c'] : []), ...notTemporary];
  const scope = countDirs ? ['-mindepth', '1'] : files;
  const probe = await serviceHelper.runCommand('find', {
    runAsRoot: true,
    logError: false,
    timeout: PRIVILEGED_PROBE_TIMEOUT_MS,
    params: [dirPath, ...scope, '-print', '-quit'],
  });
  if (probe.error) {
    log.warn(`privilegedSubtreeHoldsContent - ${dirPath} could not be read even as root: ${probe.error.message}`);
    return PrivilegedProbe.UNKNOWN;
  }
  return (probe.stdout || '').trim() ? PrivilegedProbe.FOUND : PrivilegedProbe.NONE;
}

/**
 * Whether a volume-root entry is the owner's data rather than scaffolding.
 *
 * The sync scope is what the syncthing index describes, and a volume carries
 * entries at its root that the index never counts and a wipe never removes:
 * syncthing's own control files, the `lost+found` every ext4 volume is formatted
 * with, the executor's staging directory, the `/backup` subtree, and each
 * directory the specification declared `ml:`. Read against the DISK they are the
 * whole answer to "is anything here", which is why a walk that counts them can
 * never find a volume empty.
 *
 * The set is the one the folder's own ignore lines describe, asked of them rather
 * than restated here, because the disk walk and the index read have to agree: a
 * name one treats as the owner's and the other does not puts the two sides of the
 * phantom check on different scopes.
 *
 * @param {string} name - a single volume-root path component, not a path
 * @param {string[]} lines - the ignore lines syncthing holds for the folder
 * @returns {boolean}
 */
function isSyncedPayloadName(name, lines) {
  return isSyncedRootName(name, lines);
}

/**
 * Like checkDirectoryHasContent, but counts entries inside the folder's SYNC
 * SCOPE - the same scope the syncthing index describes (globalBytes). What is not
 * synced payload is skipped so it cannot mask a genuinely empty dataset; the set is
 * isSyncedPayloadName, anchored to the root because that is where every one of those
 * exclusions is anchored in .stignore.
 *
 * WHETHER A DIRECTORY IS CONTENT IS THE CALLER'S TO DECIDE, from what the index
 * claims, because the two readings answer different questions and each is wrong for
 * the other. Counting directories is required of a folder whose payload is empty
 * directories - the index counts each directory entry, so it has bytes and no files,
 * and a files-only walk calls it a phantom (the 2026-07-04 false positive that
 * stopped healthy apps and held them down). Counting them is fatal to a folder whose
 * payload is files: FluxOS creates the primary mount and every m: directory and a
 * wipe preserves them, so the volume reads occupied whatever it holds and a stale
 * index over emptied data is never caught.
 * @param {string} dirPath - Directory path to check
 * @param {string[]} lines - the ignore lines syncthing holds for the folder
 * @param {{countDirs?: boolean, limit?: number, bytesOnly?: boolean, fileMountNames?: string[]|null}} options -
 *   whether a directory is content in its own right, which the caller decides from what the
 *   index claims, how many entries end the walk, whether only a file with bytes is content,
 *   and which empty files are the node's (countFilesUpTo)
 * @returns {Promise<{hasContent: boolean, fileCount: number, readable: boolean}>}
 *   whether the scope holds the owner's data, how many entries this process counted
 *   itself (a privileged probe answers the question, never with a number), and
 *   whether the answer was established at all
 */
async function checkDirectoryHasSyncScopedContent(dirPath, lines, {
  countDirs = true, limit = 100, bytesOnly = false, fileMountNames = null,
} = {}) {
  const { count, unreadable } = await countFilesUpTo(dirPath, limit, {
    excludeRoot: (name) => !isSyncedPayloadName(name, lines),
    countDirs,
    bytesOnly,
    fileMountNames,
    syncedOnly: true,
  });
  if (count > 0 || unreadable.length === 0) {
    return { hasContent: count > 0, fileCount: count, readable: true };
  }

  // Nothing found, and part of the scope was never shown to this process - the state a
  // container leaves behind whenever it owns its mount point and keeps it to itself.
  // Root reads what the walk was refused.
  const subtrees = unreadable.slice(0, PRIVILEGED_PROBE_LIMIT);
  let readable = subtrees.length === unreadable.length;
  // eslint-disable-next-line no-restricted-syntax
  for (const subtree of subtrees) {
    // eslint-disable-next-line no-await-in-loop
    const verdict = await privilegedSubtreeHoldsContent(subtree, countDirs, bytesOnly);
    if (verdict === PrivilegedProbe.FOUND) {
      return { hasContent: true, fileCount: count, readable: true };
    }
    if (verdict === PrivilegedProbe.UNKNOWN) readable = false;
  }
  return { hasContent: false, fileCount: count, readable };
}

/**
 * The ignore lines a volume carries: the ones syncthing goes by for the folder on it.
 * Read from the volume's own `.stignore`, so they are known where syncthing cannot be
 * asked: for a folder that is paused, and for a volume mounted where syncthing has no
 * folder.
 * @param {string} at Where the volume is mounted.
 * @returns {Promise<string[]|null>} No lines when the volume carries no file; null when
 *   the file could not be read
 */
async function linesOnVolume(at) {
  const file = path.join(at, '.stignore');
  const text = await fs.promises.readFile(file, 'utf8').catch(async (error) => {
    if (error.code === 'ENOENT') return '';
    const read = await serviceHelper.runCommand('cat', { runAsRoot: true, params: [file], logError: false });
    return read.error ? null : read.stdout;
  });
  return text === null ? null : text.split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * Whether a volume holds any of the data its folder replicates: a file under a
 * directory the app mounts, counted under the volume's own ignore lines.
 * @param {string} at Where the volume is mounted.
 * @returns {Promise<boolean|null>} null when its lines or its directory could not be read
 */
async function volumeHoldsData(at) {
  const lines = await linesOnVolume(at);
  if (!lines) return null;
  const disk = await checkDirectoryHasSyncScopedContent(at, lines, { countDirs: false, limit: 1 });
  if (disk.hasContent) return true;
  return disk.readable ? false : null;
}

module.exports = {
  countFilesUpTo,
  checkDirectoryHasContent,
  checkDirectoryHasSyncScopedContent,
  isSyncedPayloadName,
  linesOnVolume,
  volumeHoldsData,
};
