const fs = require('node:fs/promises');
const path = require('node:path');
const config = require('config');
const serviceHelper = require('../serviceHelper');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const { FILE_MOUNTS_FOLDER, SYNCTHING_FOLDER_MARKER, SYNCTHING_IGNORE_FILE } = require('./volumeReservedNames');

/**
 * Where an app's file mounts are kept in its volume.
 *
 * A file mount (`f:<name>:<path>`) is one file with two names in the volume: the
 * file of that name in the file-mounts folder, and the name itself at the volume
 * root. A container created by this release mounts the folder's file; a container
 * created to bind the root name gets the same file through it. The two names are
 * hard links of one file whenever the node has settled them, and whatever replaces
 * either by a rename (syncthing, a file operation) leaves them apart until the
 * node settles them again, which it does before every start.
 *
 * Which of two copies that have come apart is the mount is, on a volume that has never
 * replicated, the folder's: this node alone writes there, and what replaces a file mount
 * replaces the folder's file, which the root name then follows. On any other it follows
 * the network's floor and not this node's own release, since every node holding the app
 * has to replicate the same path:
 *
 * - below fileMountsInFolderFrom a node on an earlier release may hold the app.
 *   It replicates the root name only, so both names are replicated here and the
 *   copy that changed last is the mount: the one whose file syncthing has yet to
 *   record, or else the one syncthing recorded last;
 * - from fileMountsInFolderFrom every holder replicates the folder's file, and it
 *   is the mount.
 */

/**
 * Whether the file-mounts folder holds the app's file mounts on every node that
 * can hold the app.
 * @returns {boolean}
 */
function keptInFolder() {
  return serviceHelper.semverAtLeast(config.minimumFluxOSAllowedVersion, config.fileMountsInFolderFrom);
}

/**
 * A file mount's path in the file-mounts folder, relative to the volume root.
 * @param {string} name The mount's file name.
 * @returns {string}
 */
function folderRelative(name) {
  return path.posix.join(FILE_MOUNTS_FOLDER, name);
}

/**
 * The names at the top of a component's volume that replicate: appdata, its
 * directory mounts, the file-mounts folder when it has file mounts, and, while a
 * node on an earlier release can hold the app, each file mount's own name.
 * @param {{folders: string[], files: string[]}|null} mounts From mountParser.volumeMountsOf.
 * @returns {string[]|null} Null when the mounts are not known.
 */
function replicatedTopNames(mounts) {
  if (!mounts) return null;
  return [
    'appdata',
    ...mounts.folders,
    ...(mounts.files.length ? [FILE_MOUNTS_FOLDER] : []),
    ...(keptInFolder() ? [] : mounts.files),
  ];
}

/**
 * What is at a path, looked at as itself.
 * @param {string} entry
 * @returns {Promise<import('node:fs').Stats|null>} Null when nothing is there.
 */
async function lookAt(entry) {
  return fs.lstat(entry).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

/**
 * Whether a mounted volume has a file-mounts folder, which is whether its
 * specification gives it file mounts: one still catching up has the folder before
 * any file has come.
 * @param {string} mount Where the volume is mounted.
 * @returns {Promise<boolean>}
 */
async function hasFolder(mount) {
  const folder = await lookAt(path.join(mount, FILE_MOUNTS_FOLDER));
  return Boolean(folder) && folder.isDirectory();
}

/**
 * Runs a command on the volume as root.
 * @param {string} command
 * @param {string[]} params
 * @returns {Promise<void>}
 * @throws {Error} When the command failed.
 */
async function asRoot(command, params) {
  const { error } = await serviceHelper.runCommand(command, { runAsRoot: true, params, logError: false });
  if (error) throw error;
}

/**
 * Syncthing's record of a path in a folder: its size, its modification time, and
 * its place in the changes syncthing has seen there (`sequence`: later changes
 * have higher numbers). A count of this node's own, so it orders two changes
 * whatever clock stamped the files.
 * @param {string} folderId The synced folder, named as the volume is.
 * @param {string} relative The path in it.
 * @returns {Promise<{sequence: number, size: number, modified: string, deleted: boolean}|null>} Null when syncthing has no record of the path, or no such folder.
 * @throws {Error} When syncthing could not be asked: that is not an answer about the path.
 */
async function recordOf(folderId, relative) {
  // eslint-disable-next-line global-require
  const syncthingService = require('../syncthingService');
  const record = await syncthingService.getDbFile(folderId, relative).catch((error) => {
    if (error?.httpStatus === 404) return null;
    throw error;
  });
  const local = record?.local;
  return local && Number.isInteger(local.sequence) && local.sequence > 0 ? local : null;
}

/**
 * How many empty files syncthing's indexes list under a volume's file mounts: each
 * one's name in the file-mounts folder and its own name at the volume's top. Both
 * whatever the network's floor: a volume an earlier release made has the name at the
 * top alone, and one settled below the floor lists both until its ignore lines leave
 * the top one out. The node makes a file mount as an empty file, and syncthing counts
 * an empty file as a file, once for each of its names: these are the files of a volume
 * that are there before the app or its owner has written anything.
 * @param {string} folderId The synced folder, named as the volume is.
 * @param {string[]} names The volume's file mounts, by its app's specification.
 * @returns {Promise<{local: number, global: number}|null>} Those this node's own index lists, and those the cluster's does. Null when syncthing does not say.
 */
async function emptyFilesIndexed(folderId, names) {
  // eslint-disable-next-line global-require
  const syncthingService = require('../syncthingService');
  // A name the ignore lines leave out keeps a record, marked invalid, that syncthing counts nowhere.
  const isEmptyFile = (entry) => entry?.type === 'FILE_INFO_TYPE_FILE' && entry.deleted !== true && entry.invalid !== true && entry.size === 0;
  const counted = { local: 0, global: 0 };
  try {
    // eslint-disable-next-line no-restricted-syntax
    for (const relative of names.flatMap((name) => [folderRelative(name), name])) {
      // eslint-disable-next-line no-await-in-loop
      const record = await syncthingService.getDbFile(folderId, relative).catch((error) => {
        // no record of the path is an answer: no index lists it
        if (error?.httpStatus === 404) return null;
        throw error;
      });
      if (isEmptyFile(record?.local)) counted.local += 1;
      if (isEmptyFile(record?.global)) counted.global += 1;
    }
    return counted;
  } catch (error) {
    return null;
  }
}

/**
 * A time syncthing gives (RFC 3339, to the nanosecond) as nanoseconds since the
 * epoch.
 * @param {string} time
 * @returns {bigint|null} Null when it is not such a time.
 */
function nanosecondsOf(time) {
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(time ?? '');
  if (!parts) return null;
  const whole = Date.parse(`${parts[1]}${parts[3]}`);
  if (Number.isNaN(whole)) return null;
  return BigInt(whole) * 1000000n + BigInt((parts[2] ?? '').padEnd(9, '0'));
}

/**
 * Whether the file at a path is the one syncthing's record of the path describes:
 * the size and the modification time it recorded. Syncthing puts a file in place
 * before it records it, so a file its record does not describe has changed since
 * everything syncthing has recorded.
 * @param {string} entry The file's path.
 * @param {{size: number, modified: string, deleted: boolean}} record From recordOf.
 * @returns {Promise<boolean>}
 */
async function isTheFileRecorded(entry, record) {
  const file = await fs.lstat(entry, { bigint: true });
  return !record.deleted && BigInt(record.size) === file.size && nanosecondsOf(record.modified) === file.mtimeNs;
}

/**
 * Whether a volume is, or has been, one syncthing replicates: it holds syncthing's
 * marker or its ignore lines, which it is given when it is made for a replicated
 * component or when its folder is first configured, and keeps.
 * @param {string} mount Where the volume is mounted.
 * @returns {Promise<boolean>}
 */
async function hasReplicated(mount) {
  const own = await Promise.all([SYNCTHING_FOLDER_MARKER, SYNCTHING_IGNORE_FILE].map((name) => lookAt(path.join(mount, name))));
  return own.some(Boolean);
}

/**
 * Which of a file mount's two copies, come apart, is the mount.
 * @param {string} mount Where the volume is mounted.
 * @param {string} name The mount's file name.
 * @returns {Promise<'folder'|'root'|null>} Null when both copies have changed since syncthing recorded either, and it has yet to say which came last.
 * @throws {Error} When syncthing had to be asked and could not be.
 */
async function copyThatIsTheMount(mount, name) {
  if (keptInFolder() || !(await hasReplicated(mount))) return 'folder';
  const folderId = path.basename(mount);
  const [atRoot, inFolder] = await Promise.all([recordOf(folderId, name), recordOf(folderId, folderRelative(name))]);
  // A node on an earlier release reads the root name, so without syncthing's word
  // on both copies the root name stands.
  if (!atRoot || !inFolder) return 'root';
  const [rootRecorded, folderRecorded] = await Promise.all([
    isTheFileRecorded(path.join(mount, name), atRoot),
    isTheFileRecorded(path.join(mount, FILE_MOUNTS_FOLDER, name), inFolder),
  ]);
  if (rootRecorded && folderRecorded) return inFolder.sequence > atRoot.sequence ? 'folder' : 'root';
  if (rootRecorded) return 'folder';
  if (folderRecorded) return 'root';
  return null;
}

/**
 * Makes one file mount's two names one plain file, creating it empty when
 * neither is there. A plain file at the top of a volume in which the folder cannot
 * be made is left the mount by that name alone, as an earlier release made it: a
 * container that binds the name starts on it, one that mounts the folder's file is
 * not made (requirePlainFolderFiles), and each later settle tries again.
 * @param {string} mount Where the volume is mounted.
 * @param {string} name The mount's file name.
 * @param {function(): Promise<void>} openTop Lets the entries of the volume's top folder change; called only when one has to.
 * @returns {Promise<void>}
 * @throws {Error} When either name is taken by something that is not a plain file, the folder's place by something that is not a folder, both copies have changed since syncthing recorded either, or the copies differ and syncthing could not be asked.
 */
async function settleOne(mount, name, openTop) {
  const folder = path.join(mount, FILE_MOUNTS_FOLDER);
  const atRoot = path.join(mount, name);
  const inFolder = path.join(folder, name);
  // The folder first: a path through a link that stands in its place is not in it.
  const folderIs = await lookAt(folder);
  if (folderIs && !folderIs.isDirectory()) throw new Error(`Refused: ${FILE_MOUNTS_FOLDER} in the volume is not a plain directory`);
  const [root, kept] = await Promise.all([lookAt(atRoot), folderIs ? lookAt(inFolder) : null]);

  if (root && !root.isFile()) throw new Error(`Refused: ${name} in the volume is not a plain file`);
  if (kept && !kept.isFile()) throw new Error(`Refused: ${folderRelative(name)} in the volume is not a plain file`);
  if (root && kept && root.ino === kept.ino && root.dev === kept.dev) return;

  if (!folderIs) {
    await openTop();
    try {
      await asRoot('mkdir', ['-m', '777', folder]);
    } catch (error) {
      if (!root) throw error;
      log.warn(`fileMounts - ${FILE_MOUNTS_FOLDER} could not be made in ${path.basename(mount)}, and ${name} stays the file at its top: ${error.message}`);
      fluxEventBus.count('volume:fileMounts', path.basename(mount), 'folderNotMade');
      return;
    }
  }
  // -P: a name that has become a link since it was looked at is linked as the
  // link it is, which the look before a start then refuses.
  let now;
  if (!root && !kept) {
    // Open to any container user, as every path the node makes in a volume is.
    await asRoot('install', ['-m', '777', '-T', '/dev/null', inFolder]);
    await openTop();
    await asRoot('ln', ['-P', '-T', inFolder, atRoot]);
    now = 'made';
  } else if (!kept) {
    await asRoot('ln', ['-P', '-T', atRoot, inFolder]);
    now = 'root';
  } else {
    const theMount = root ? await copyThatIsTheMount(mount, name).catch((error) => {
      throw new Error(`Refused: ${name} and ${folderRelative(name)} in the volume differ, and syncthing could not be asked which changed last (${error.message})`);
    }) : 'folder';
    if (!theMount) throw new Error(`Refused: ${name} and ${folderRelative(name)} in the volume are both changing`);
    if (theMount === 'folder') {
      await openTop();
      await asRoot('ln', ['-P', '-T', '-f', inFolder, atRoot]);
    } else {
      await asRoot('ln', ['-P', '-T', '-f', atRoot, inFolder]);
    }
    now = theMount;
  }
  // Which copy both names are now: one just made, the root name's, or the folder's.
  fluxEventBus.publish('volume:fileMountSettled', { volume: path.basename(mount), name, file: now });
}

/**
 * Makes each named file mount's two names one plain file.
 * @param {string} mount Where the volume is mounted.
 * @param {string[]} names The mounts' file names.
 * @param {function(): Promise<void>} openTop Lets the entries of the volume's top folder change; called only when one has to.
 * @returns {Promise<void>}
 * @throws {Error} What settleOne throws.
 */
async function settle(mount, names, openTop) {
  // eslint-disable-next-line no-restricted-syntax
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    await settleOne(mount, name, openTop);
  }
}

/**
 * Whether a name at the top of a volume is a file mount the folder holds a file
 * for: the folder has an entry of that name, and at the top the name is free or
 * a plain file.
 * @param {string} mount Where the volume is mounted.
 * @param {string} name A name at the volume's top.
 * @returns {Promise<boolean>}
 */
async function holds(mount, name) {
  if (!(await hasFolder(mount))) return false;
  const [root, kept] = await Promise.all([lookAt(path.join(mount, name)), lookAt(path.join(mount, FILE_MOUNTS_FOLDER, name))]);
  return Boolean(kept) && (!root || root.isFile());
}

/**
 * Where to read a file mount named by either of its names, `<name>` or
 * `file-mounts/<name>`. The two are one file on a node whose folder sends; on one
 * that receives, syncthing brings them one by one, or only one of them.
 * @param {string} mount Where the volume is mounted.
 * @param {string} relative A path in the volume.
 * @returns {Promise<string>} The path in the volume of the copy that is the mount;
 *   `relative` itself when it names no file mount.
 */
async function currentCopy(mount, relative) {
  const name = path.dirname(relative) === FILE_MOUNTS_FOLDER ? path.basename(relative) : relative;
  if (!name || name.includes(path.sep) || !(await holds(mount, name))) return relative;
  const [root, kept] = await Promise.all([lookAt(path.join(mount, name)), lookAt(path.join(mount, FILE_MOUNTS_FOLDER, name))]);
  if (!root || (root.ino === kept.ino && root.dev === kept.dev)) return folderRelative(name);
  // Both changing, or syncthing could not be asked: the name at the top is the one every release writes.
  return (await copyThatIsTheMount(mount, name).catch(() => null)) === 'folder' ? folderRelative(name) : name;
}

/**
 * Whether an entry of the file-mounts folder is a file mount's file: a plain
 * file of its name is at the volume's top, where settling a mount puts it.
 * @param {string} mount Where the volume is mounted.
 * @param {string} name The entry's name in the folder.
 * @returns {Promise<boolean>}
 */
async function isMountFile(mount, name) {
  const root = await lookAt(path.join(mount, name));
  return Boolean(root) && root.isFile();
}

/**
 * Makes a file mount's name at the top the file the folder holds, for a folder's
 * file that has just been replaced. Does nothing unless both are plain files and
 * the name is already there: a name is made only by settling a mount.
 * @param {string} mount Where the volume is mounted.
 * @param {string} name The mount's file name.
 * @param {function(): Promise<void>} openTop Lets the entries of the volume's top folder change; called only when one has to.
 * @returns {Promise<void>}
 */
async function nameFollowsFolder(mount, name, openTop) {
  if (!(await hasFolder(mount))) return;
  const [root, kept] = await Promise.all([lookAt(path.join(mount, name)), lookAt(path.join(mount, FILE_MOUNTS_FOLDER, name))]);
  if (!root || !kept || !root.isFile() || !kept.isFile()) return;
  if (root.ino === kept.ino && root.dev === kept.dev) return;
  await openTop();
  await asRoot('ln', ['-P', '-T', '-f', path.join(mount, FILE_MOUNTS_FOLDER, name), path.join(mount, name)]);
  fluxEventBus.publish('volume:fileMountSettled', { volume: path.basename(mount), name, file: 'folder' });
}

/**
 * Throws unless each named file of a volume's file-mounts folder is a plain file
 * in a plain folder: what a container given `file-mounts/<name>` is about to
 * mount. Looked at with the volume's top folder fixed, the folder is the one that
 * stays there.
 * @param {string} mount Where the volume is mounted.
 * @param {string[]} names File names in the folder.
 * @returns {Promise<void>}
 * @throws {Error} When the folder is not a plain directory, or a file is missing or not a plain file.
 */
async function requirePlainFolderFiles(mount, names) {
  if (!names.length) return;
  const folder = await lookAt(path.join(mount, FILE_MOUNTS_FOLDER));
  if (!folder || !folder.isDirectory()) throw new Error(`Refused: ${FILE_MOUNTS_FOLDER} in the volume is not a plain directory`);
  // eslint-disable-next-line no-restricted-syntax
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    const kept = await lookAt(path.join(mount, FILE_MOUNTS_FOLDER, name));
    if (!kept || !kept.isFile()) throw new Error(`Refused: ${folderRelative(name)} in the volume is not a plain file`);
  }
}

/**
 * The entries at a volume's top that are file mounts, out of those a container
 * binds: one the folder holds a file for, or one that is a plain file there.
 * @param {string} mount Where the volume is mounted.
 * @param {string[]} entries Names at the volume's top.
 * @returns {Promise<string[]>}
 */
async function fileMountsAmong(mount, entries) {
  // Asked of the folder only when it is one: a path through a link that stands in
  // its place is not in it. A plain file at the top is then still named, and
  // settling it refuses what stands there.
  const folderIsOne = await hasFolder(mount);
  const found = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const entry of entries) {
    // eslint-disable-next-line no-await-in-loop
    const [root, kept] = await Promise.all([lookAt(path.join(mount, entry)), folderIsOne ? lookAt(path.join(mount, FILE_MOUNTS_FOLDER, entry)) : null]);
    if (kept || (root && root.isFile())) found.push(entry);
  }
  return found;
}

/**
 * The names at a volume's top that are a file mount's second name: the folder
 * holds a file of each, and it is a plain file there. A listing of the top shows
 * a file mount where it is kept, in its folder, and not these.
 * @param {string} mount Where the volume is mounted.
 * @returns {Promise<string[]>}
 */
async function secondNames(mount) {
  if (!(await hasFolder(mount))) return [];
  const entries = await fs.readdir(path.join(mount, FILE_MOUNTS_FOLDER)).catch(() => []);
  const found = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const name of entries) {
    // eslint-disable-next-line no-await-in-loop
    const root = await lookAt(path.join(mount, name));
    if (root && root.isFile()) found.push(name);
  }
  return found;
}

module.exports = {
  keptInFolder,
  folderRelative,
  replicatedTopNames,
  hasFolder,
  secondNames,
  emptyFilesIndexed,
  settle,
  requirePlainFolderFiles,
  fileMountsAmong,
  holds,
  currentCopy,
  isMountFile,
  nameFollowsFolder,
};
