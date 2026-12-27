const fs = require('node:fs/promises');
const path = require('node:path');
const serviceHelper = require('../serviceHelper');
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
 * The flag is on at rest and through every container start, with one exception:
 * while a node on an earlier release can hold an app (fileMounts.keptInFolder is
 * false), a volume with file mounts replicates them by their names at the top,
 * which syncthing replaces by a rename. Its top folder is fixed for each start
 * and open at rest.
 *
 * Every function here takes the path a volume is MOUNTED at. On a path with no
 * volume mounted the flag belongs to the bare mount point, which is fixed for a
 * reason of its own.
 */

// The folders the node keeps at the top of every volume: where file operations
// stage their work, and where backup archives go.
const NODE_FOLDERS = [STAGING_ROOT, 'backup'];

// One turn at a time per volume, so the flag is never set under a write the node
// is making at the top, nor lifted under a start that has just read it.
const turns = new Map();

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
}

/**
 * The node's folders a volume's top folder does not hold yet. A name taken by
 * anything else is left as it is: what uses the folder refuses what is there.
 * @param {string} mount
 * @returns {Promise<string[]>} Host paths.
 */
async function missingNodeFolders(mount) {
  const missing = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const name of NODE_FOLDERS) {
    const folder = path.join(mount, name);
    // eslint-disable-next-line no-await-in-loop
    const present = await fs.lstat(folder).then(() => true, (error) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!present) missing.push(folder);
  }
  return missing;
}

/**
 * Whether a volume's top folder is fixed between container starts.
 * @param {string} mount
 * @returns {Promise<boolean>}
 */
async function fixedAtRest(mount) {
  return fileMounts.keptInFolder() || !(await fileMounts.holdsFileMounts(mount));
}

/**
 * Runs work when every earlier turn on the volume has ended, and owns the flag
 * for as long as the turn lasts.
 *
 * The flag changes only through what work is handed: `open` lifts it, `fix` sets
 * it with the node's folders made, `rest` leaves the folder as it is kept between
 * starts. A turn that changed the flag ends by putting the folder at rest,
 * whether work returned or threw, so nothing that takes a turn has an undoing of
 * its own to get right. A turn that never touched the flag runs no command.
 * @param {string} mount
 * @param {function({open: Function, fix: Function, rest: Function}): Promise<*>} work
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
    await setFlag(mount, fixed);
    left = fixed;
  };
  const makeNodeFolders = async () => {
    const missing = await missingNodeFolders(mount);
    if (!missing.length) return;
    await set(false);
    const { error } = await serviceHelper.runCommand('mkdir', { runAsRoot: true, params: missing, logError: false });
    if (error) throw new Error(`The node's folders could not be made in ${path.basename(mount)}: ${error.message}`);
  };
  const top = {
    open: () => set(false),
    fix: async () => {
      await makeNodeFolders();
      await set(true);
    },
    rest: async () => {
      await makeNodeFolders();
      await set(await fixedAtRest(mount));
    },
  };
  try {
    let result;
    try {
      result = await work(top);
    } catch (error) {
      // What work threw is the cause: a folder that then cannot be put at rest
      // either does not replace it.
      if (left !== undefined) await top.rest().catch(() => {});
      throw error;
    }
    if (left !== undefined) await top.rest();
    return result;
  } finally {
    end();
    if (turns.get(mount) === through) turns.delete(mount);
  }
}

/**
 * Puts a volume's top folder in the state it is kept in between starts: fixed,
 * so its entries are the ones it has, or open on a volume fixedAtRest excepts.
 * @param {string} mount Where the volume is mounted.
 * @returns {Promise<void>}
 * @throws {Error} When the top folder could not be fixed.
 */
async function settleTopLevel(mount) {
  await inTurn(mount, (top) => top.rest());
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
  settleTopLevel,
  withTopLevel,
  withTopLevelOpen,
  whileTopLevelsFixed,
};
