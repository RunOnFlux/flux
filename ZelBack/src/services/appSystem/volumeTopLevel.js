const fs = require('node:fs/promises');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const serviceHelper = require('../serviceHelper');
const log = require('../../lib/log');
const fluxEventBus = require('../utils/fluxEventBus');
const { STAGING_ROOT } = require('./volumeReservedNames');
const fileMounts = require('./fileMounts');

/**
 * The top folder of an app's volume.
 *
 * It holds what the app's containers bind - appdata and the mounts its
 * specification declares - beside the node's own folders. Docker resolves a bind
 * source by path each time a container starts, and the file-operation containers
 * and syncthing both write to the volume as root, so the top folder carries the
 * filesystem's immutable flag: nobody can create, rename, replace or remove an
 * entry in it while the flag is on, and only the node lifts it. What is inside
 * each entry stays as writable as it was.
 *
 * The flag is on at rest and through every container start, with one exception, a
 * volume whose app has file mounts in it while syncthing has something to put at
 * its top. Its top folder is fixed for each start and open at rest:
 * - while a node on an earlier release can hold the app (fileMounts.keptInFolder
 *   is false), the file mounts replicate by their names at the top, which
 *   syncthing replaces by a rename;
 * - until the volume has its file-mounts folder. A volume an earlier release made
 *   has none, and on a node that only receives the folder syncthing makes it.
 *
 * Every function here takes the path a volume is MOUNTED at. On a path with no
 * volume mounted the flag belongs to the bare mount point, which is fixed for a
 * reason of its own.
 */

// The folders the node keeps in every volume: where file operations stage their
// work, and where backup archives go. A parent comes before what is in it.
//
// FluxOS itself writes and removes archives, as the account it runs under, so the
// backup folders belong to that account. The staging folder is used only by file
// operation containers, which are root.
const OWN_FOLDERS = ['backup', 'backup/local', 'backup/remote'];
const NODE_FOLDERS = [STAGING_ROOT, ...OWN_FOLDERS];

// One turn at a time per volume, so the flag is never set under a write the node
// is making at the top, nor lifted under a start that has just read it.
const turns = new Map();

// The turn the running work holds: its mount and the means it was handed. Work started in
// a turn and left running after it carries the turn on: `ended` tells it the turn is over.
const heldTurn = new AsyncLocalStorage();

// Whether a volume's app has file mounts in it, by its mount, as the specification
// said when it was last read (restAsSpecified).
const specified = new Map();

// Whether this process last left a volume's top folder fixed, by its mount.
const leftFixed = new Map();

/**
 * Sets or lifts the immutable flag on a volume's top folder.
 * @param {string} mount
 * @param {boolean} fixed
 * @returns {Promise<void>}
 * @throws {Error} When the filesystem did not take the change.
 */
async function setFlag(mount, fixed) {
  const { error } = await serviceHelper.runCommand('chattr', { runAsRoot: true, params: [fixed ? '+i' : '-i', mount], logError: false });
  if (error) {
    throw new Error(`The top folder of ${path.basename(mount)} could not be ${fixed ? 'fixed' : 'opened'}: ${error.message}`);
  }
  fluxEventBus.count('volume:topFolder', path.basename(mount), fixed ? 'fixed' : 'opened');
}

/**
 * The node's folders a volume does not hold yet. A name taken by anything else is
 * left as it is, and so is everything under it: what uses the folder refuses what
 * is there, and nothing is made through a name that is not a plain directory.
 * @param {string} mount
 * @returns {Promise<string[]>} Names relative to the mount, a parent before what is in it.
 */
async function missingNodeFolders(mount) {
  const missing = [];
  const notPlainDirectories = new Set();
  // eslint-disable-next-line no-restricted-syntax
  for (const name of NODE_FOLDERS) {
    if (notPlainDirectories.has(path.dirname(name))) {
      notPlainDirectories.add(name);
      // eslint-disable-next-line no-continue
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const stats = await fs.lstat(path.join(mount, name)).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stats) missing.push(name);
    else if (!stats.isDirectory()) notPlainDirectories.add(name);
  }
  return missing;
}

/**
 * Makes the node's folders a volume does not hold yet, each owned by the account
 * that uses it.
 * @param {string} mount Where the volume is mounted, or where its contents are staged.
 * @param {function(): Promise<void>} [beforeMaking] Runs once before the first folder is made.
 * @returns {Promise<void>}
 * @throws {Error} When a folder could not be made.
 */
async function makeNodeFolders(mount, beforeMaking = async () => {}) {
  const missing = await missingNodeFolders(mount);
  if (!missing.length) return;
  await beforeMaking();
  const hostPaths = (names) => names.map((name) => path.join(mount, name));
  const own = missing.filter((name) => OWN_FOLDERS.includes(name));
  const roots = missing.filter((name) => !OWN_FOLDERS.includes(name));
  const commands = [
    roots.length && ['mkdir', hostPaths(roots)],
    own.length && ['install', ['-d', '-m', '755', '-o', String(process.getuid()), '-g', String(process.getgid()), ...hostPaths(own)]],
  ].filter(Boolean);
  // eslint-disable-next-line no-restricted-syntax
  for (const [command, params] of commands) {
    // eslint-disable-next-line no-await-in-loop
    const { error } = await serviceHelper.runCommand(command, { runAsRoot: true, params, logError: false });
    if (error) throw new Error(`The node's folders could not be made in ${path.basename(mount)}: ${error.message}`);
  }
}

/**
 * Whether a volume's top folder is fixed between container starts. Until the
 * specification has been read, a volume is taken to have file mounts when it has
 * their folder.
 * @param {string} mount
 * @returns {Promise<boolean>}
 */
async function fixedAtRest(mount) {
  const hasFolder = await fileMounts.hasFolder(mount);
  if (!(specified.get(mount) ?? hasFolder)) return true;
  return fileMounts.keptInFolder() && hasFolder;
}

/**
 * Runs work when every earlier turn on the volume has ended, and owns the flag
 * for as long as the turn lasts.
 *
 * The flag changes only through what work is handed: `open` lifts it, `makeFolders`
 * lifts it to make the node's folders the volume lacks, `fix` sets it, `rest` leaves
 * the folder as it is kept between starts. A turn that changed the flag ends by putting the folder at rest,
 * whether work returned or threw, so nothing that takes a turn has an undoing of
 * its own to get right. A turn that never touched the flag runs no command.
 * @param {string} mount
 * @param {function({open: Function, makeFolders: Function, fix: Function, rest: Function}): Promise<*>} work
 * @returns {Promise<*>} What work returned.
 * @throws {Error} What work threw; when it returned, that the top folder could not be put at rest.
 */
async function inTurn(mount, work) {
  const earlier = turns.get(mount) ?? Promise.resolve();
  let end;
  const mine = new Promise((resolve) => { end = resolve; });
  const through = earlier.then(() => mine);
  turns.set(mount, through);
  await earlier;
  // How this turn last left the flag: undefined while it has not touched it,
  // null while a change is under way or did not take.
  let left;
  const set = async (fixed) => {
    if (left === fixed) return;
    left = null;
    leftFixed.delete(mount);
    await setFlag(mount, fixed);
    left = fixed;
    leftFixed.set(mount, fixed);
  };
  const top = {
    open: () => set(false),
    makeFolders: () => makeNodeFolders(mount, () => set(false)),
    fix: () => set(true),
    rest: async () => set(await fixedAtRest(mount)),
  };
  const held = { mount, top, ended: false };
  try {
    let result;
    try {
      result = await heldTurn.run(held, () => work(top));
    } catch (error) {
      // What work threw is the cause: a folder that then cannot be put at rest
      // either does not replace it.
      if (left !== undefined) await top.rest().catch(() => {});
      throw error;
    }
    if (left !== undefined) await top.rest();
    return result;
  } finally {
    held.ended = true;
    end();
    if (turns.get(mount) === through) turns.delete(mount);
  }
}

/**
 * Settles the top folder of a volume newly mounted: the node's folders it lacks are
 * made, and the folder is put in the state it is kept in between starts: fixed, so
 * its entries are the ones it has, or open on a volume fixedAtRest excepts. A volume
 * the folders cannot be made in is put so without them: nothing a container binds
 * is among them, and what uses one asks for it when it runs (requireNodeFolders).
 * @param {string} mount Where the volume is mounted.
 * @returns {Promise<void>}
 * @throws {Error} When the top folder could not be fixed.
 */
async function settleTopLevel(mount) {
  await inTurn(mount, async (top) => {
    try {
      await top.makeFolders();
    } catch (error) {
      log.warn(`volumeTopLevel - ${error.message}; its top folder is kept as it is without them`);
      fluxEventBus.count('volume:nodeFolders', path.basename(mount), 'notMade');
    }
    await top.rest();
  });
}

/**
 * Has the node's folders in a volume, for what is about to use one: a file operation
 * that stages its work, a backup or a restore. Missing ones are made in the volume's
 * turn, the top folder lifted for it and put back as it is kept between starts; work
 * that already holds the turn makes them in it.
 * @param {string} mount Where the volume is mounted.
 * @returns {Promise<void>}
 * @throws {Error} When a folder could not be made.
 */
async function requireNodeFolders(mount) {
  if (!(await missingNodeFolders(mount)).length) return;
  const held = heldTurn.getStore();
  if (held?.mount === mount && !held.ended) {
    await held.top.makeFolders();
    return;
  }
  await inTurn(mount, (top) => top.makeFolders());
}

/**
 * Keeps a volume's top folder between starts as its app's specification has it
 * (fixedAtRest), and puts it so now when it was last left otherwise: the
 * specification has only now been read, or has changed, or the file-mounts folder
 * has come.
 * @param {string} mount Where the volume is mounted.
 * @param {boolean} hasFileMounts Whether the app has file mounts in the volume, whichever component mounts them.
 * @returns {Promise<void>}
 * @throws {Error} When the top folder could not be put so.
 */
async function restAsSpecified(mount, hasFileMounts) {
  specified.set(mount, hasFileMounts);
  if (leftFixed.get(mount) !== await fixedAtRest(mount)) await settleTopLevel(mount);
}

/**
 * Runs work in the volume's turn, handing it the means to change the entries of
 * the top folder. The flag is lifted when work first asks and the folder is put
 * back as it is kept between starts when work ends. The node's own writes there
 * are the only ones.
 * @param {string} mount Where the volume is mounted.
 * @param {function(function(): Promise<void>): Promise<*>} work Given openTop.
 * @returns {Promise<*>} What work returned.
 * @throws {Error} What work threw, or that the top folder could not be fixed again.
 */
async function withTopLevel(mount, work) {
  return inTurn(mount, (top) => work(top.open));
}

/**
 * Runs work that changes the entries of a volume's top folder, with the flag
 * lifted for as long as it takes.
 * @param {string} mount Where the volume is mounted.
 * @param {function(): Promise<*>} work
 * @returns {Promise<*>} What work returned.
 * @throws {Error} What work threw, or that the top folder could not be fixed again.
 */
async function withTopLevelOpen(mount, work) {
  return withTopLevel(mount, async (openTop) => {
    await openTop();
    return work();
  });
}

/**
 * Runs work while the top folders of the given volumes are fixed and stay so:
 * what work reads of their entries holds until it returns.
 * @param {string[]} mounts Where the volumes are mounted.
 * @param {function(): Promise<*>} work
 * @param {function(string, function(): Promise<void>): Promise<void>} [before] Runs for each volume in its turn before its top folder is fixed, given the mount and openTop.
 * @returns {Promise<*>} What work returned.
 * @throws {Error} When a top folder could not be fixed, or what before or work threw.
 */
async function whileTopLevelsFixed(mounts, work, before) {
  // Always in one order, so two callers naming the same volumes cannot wait on each other.
  const [mount, ...rest] = [...new Set(mounts)].sort();
  if (!mount) return work();
  return inTurn(mount, async (top) => {
    if (before) await before(mount, top.open);
    await top.fix();
    return whileTopLevelsFixed(rest, work, before);
  });
}

module.exports = {
  NODE_FOLDERS,
  makeNodeFolders,
  requireNodeFolders,
  settleTopLevel,
  restAsSpecified,
  withTopLevel,
  withTopLevelOpen,
  whileTopLevelsFixed,
};
