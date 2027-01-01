const path = require('node:path');
const volumeExecutor = require('./volumeExecutor');
const { WORK_ROOT } = require('./volumeSession');

/**
 * Packing, clearing and unpacking a component's appdata for a backup or a restore.
 *
 * Everything runs in a file-operation container that sees the volume and nothing
 * else (volumeExecutor.runOnHeldVolume), so a link an owner left in the volume
 * resolves inside the container and leads nowhere on the node. The caller holds
 * the volume's reservation and has stopped everything that writes to it.
 *
 * One tar reads and writes every archive, the image's: owners are kept as the
 * numbers the archive records, which are the numbers the app's container sees,
 * whatever names this node or the image give them.
 */

const APPDATA = `${WORK_ROOT}/appdata`;

// What the name of an archive ends in while it is being written. A file so named
// in a backup folder is no backup: one a run left behind is removed
// (backupRestoreService.removeUnfinishedArchives).
const UNFINISHED_SUFFIX = '.tar.gz.partial';

/**
 * Where an archive is inside the container.
 * @param {string} type The backup folder it is in: local, remote or upload.
 * @param {string} component The component it is of.
 * @returns {string}
 */
function archivePath(type, component) {
  return `${WORK_ROOT}/backup/${type}/backup_${component.toLowerCase()}.tar.gz`;
}

/**
 * Runs one command on the volume and throws what it printed when it fails.
 * @param {string} mount Where the volume is mounted on the node.
 * @param {string[]} argv
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>} What the command printed.
 */
async function onVolume(mount, argv, signal) {
  const { exitCode, output } = await volumeExecutor.runOnHeldVolume(path.basename(mount), mount, argv, { signal });
  if (exitCode !== 0) {
    throw new Error(output.replace(/\n/g, ' ').trim() || `exit status ${exitCode}`);
  }
  return output;
}

/**
 * Reads an archive end to end without unpacking it: that it is complete and
 * readable by the tar that will unpack it, how many members it has and how many
 * bytes they come to. gzip's check is in its last bytes, so nothing short of
 * reading the whole stream says an archive is whole.
 * @param {string} mount
 * @param {string} type
 * @param {string} component
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{entries: number, bytes: number}>}
 * @throws {Error} When the archive cannot be read, or its listing is not one sizes can be read from.
 */
async function inspect(mount, type, component, { signal } = {}) {
  // Counted where the listing is made: an archive has as many lines as members,
  // and only the three totals come back. The size is the third column of GNU
  // tar's verbose listing.
  const count = '{ entries += 1; if ($3 ~ /^[0-9]+$/) { bytes += $3; sized += 1 } } END { printf "%.0f %.0f %.0f\\n", entries, bytes, sized }';
  const output = await onVolume(mount, [
    'sh', '-c', `set -o pipefail; tar --numeric-owner -tzvf "$1" | awk '${count}'`, 'inspect', archivePath(type, component),
  ], signal);
  const totals = /^(\d+) (\d+) (\d+)$/.exec(output.split('\n').at(-1).trim());
  if (!totals) throw new Error('archive listing could not be counted');
  const [entries, bytes, sized] = totals.slice(1).map(Number);
  // No member's size read as a number: a listing in another layout, whose total
  // would walk an unmeasured archive through the free-space check. An archive of
  // empty files is a real thing to restore, so the total itself is not the test.
  if (entries > 0 && sized === 0) {
    throw new Error('archive listing not in the expected format');
  }
  return { entries, bytes };
}

/**
 * The bytes appdata holds.
 * @param {string} mount
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<number>}
 */
async function appdataBytes(mount, { signal } = {}) {
  const output = await onVolume(mount, ['du', '-sb', APPDATA], signal);
  const total = /^(\d+)\s/.exec(output.split('\n').at(-1));
  if (!total) throw new Error('the size of appdata could not be read');
  return Number(total[1]);
}

/**
 * Removes everything appdata holds, and leaves appdata.
 * @param {string} mount
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<void>}
 */
async function clear(mount, { signal } = {}) {
  await onVolume(mount, ['find', APPDATA, '-mindepth', '1', '-delete'], signal);
}

/**
 * Removes everything one of the volume's backup folders holds, and leaves the folder.
 * The folder is there already: this makes none.
 * @param {string} mount
 * @param {string} type The backup folder: local, remote or upload.
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<void>}
 */
async function clearBackupFolder(mount, type, { signal } = {}) {
  await onVolume(mount, ['find', `${WORK_ROOT}/backup/${type}`, '-mindepth', '1', '-delete'], signal);
}

/**
 * Unpacks an archive into appdata, with the owners and modes it records.
 * @param {string} mount
 * @param {string} type
 * @param {string} component
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<void>}
 */
async function unpack(mount, type, component, { signal } = {}) {
  await onVolume(mount, ['tar', '--numeric-owner', '-xzf', archivePath(type, component), '-C', APPDATA], signal);
}

/**
 * Packs appdata into the component's local archive. The one a previous backup left
 * goes first, so a backup needs room for one archive beside the data. The new one
 * takes its name only once it is complete: a run that stops part way leaves no
 * archive that looks whole. The folder the archive goes in is there already:
 * this makes none.
 * @param {string} mount
 * @param {string} component
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<void>}
 */
async function pack(mount, component, { signal } = {}) {
  const script = [
    'rm -f "$1" "$3" || exit $?',
    'tar --numeric-owner -czf "$3" -C "$2" . || { status=$?; rm -f "$3"; exit $status; }',
    'mv -f "$3" "$1"',
  ].join('\n');
  const archive = archivePath('local', component);
  await onVolume(mount, ['sh', '-c', script, 'pack', archive, APPDATA, `${archive.slice(0, -'.tar.gz'.length)}${UNFINISHED_SUFFIX}`], signal);
}

module.exports = {
  UNFINISHED_SUFFIX,
  inspect,
  appdataBytes,
  clear,
  clearBackupFolder,
  unpack,
  pack,
};
