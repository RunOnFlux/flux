/**
 * The files FluxOS publishes in /run/fluxos for the other services on the node.
 *
 * A file is world-readable, since services running as other users read it. It is
 * written to a temporary file in the same directory and renamed over its name,
 * so a reader sees the old file or the new one, never a partial one, and a
 * reader watching the directory sees one rename per write.
 *
 * On ArcaneOS the unit's RuntimeDirectory makes /run/fluxos. A legacy node runs
 * FluxOS unprivileged with passwordless sudo, and /run is root's: there FluxOS
 * makes the directory, owned by its own account, through sudo when it cannot
 * write it.
 *
 * Neither writing nor removing ever throws.
 */

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const log = require('../../lib/log');
const serviceHelper = require('../serviceHelper');

const isArcane = Boolean(process.env.FLUXOS_PATH);

const RUN_DIRECTORY = '/run/fluxos';
const DIR_MODE = 0o755;
const FILE_MODE = 0o644;

/**
 * Make dir, mode DIR_MODE. On a legacy node a directory this process may not
 * make, or may not set the mode of because another account owns it, is made
 * through sudo, owned by this process's account.
 * @param {string} dir - the directory
 * @returns {Promise<void>} Rejects when the directory cannot be made.
 */
async function makeDirectory(dir) {
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, DIR_MODE);
  } catch (error) {
    if (isArcane || (error.code !== 'EACCES' && error.code !== 'EPERM')) throw error;
    const { uid, gid } = os.userInfo();
    const { error: sudoError } = await serviceHelper.runCommand('install', {
      runAsRoot: true,
      params: ['-d', '-m', DIR_MODE.toString(8), '-o', String(uid), '-g', String(gid), dir],
    });
    if (sudoError) throw new Error(`${error.message}; sudo install -d failed: ${sudoError.message || sudoError}`);
  }
}

/**
 * Write `name` in `dir`, replacing it in one rename. Never rejects.
 * @param {string} name - the file's name
 * @param {string} content - what it holds
 * @param {{dir?: string}} [options] - the directory the file is written in
 * @returns {Promise<boolean>} True when the file was written.
 */
async function writeRunFile(name, content, { dir = RUN_DIRECTORY } = {}) {
  const file = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
  try {
    // Explicit modes: the process umask applies to mkdir and to a file's creation.
    await makeDirectory(dir);
    await fs.writeFile(tmp, `${content}\n`, { mode: FILE_MODE });
    await fs.chmod(tmp, FILE_MODE);
    await fs.rename(tmp, file);
  } catch (error) {
    log.error(`${file} could not be written: ${error.message}`);
    await fs.rm(tmp, { force: true }).catch(() => {});
    return false;
  }
  return true;
}

/**
 * Remove `name` from `dir`. Synchronous, so it completes before a process.exit
 * that follows it. Never throws.
 * @param {string} name - the file's name
 * @param {{dir?: string}} [options] - the directory the file is in
 * @returns {boolean} True when a file was removed.
 */
function removeRunFile(name, { dir = RUN_DIRECTORY } = {}) {
  const file = path.join(dir, name);
  try {
    fsSync.unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') log.warn(`${file} could not be removed: ${error.message}`);
    return false;
  }
  return true;
}

module.exports = {
  RUN_DIRECTORY,
  removeRunFile,
  writeRunFile,
};
