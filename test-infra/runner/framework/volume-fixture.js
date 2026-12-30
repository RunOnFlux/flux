// Fixtures on an app's volume, for the file-operation suites.
//
// Everything here writes through the NODE container (execInContainer), because
// the volume is a loop-mounted file inside it and the runner cannot see it from
// the host.
//
// Every seeding function asserts what it produced. Two of this feature's
// security tests have already passed for the wrong reason - one built its
// archive inside a read-only container so the archive never existed, another
// used tar -h so the "symlink" in it was a regular file - and both read as
// clean passes. A fixture that silently did not happen turns an assertion into
// decoration, so the check belongs next to the write, not in the test.

import { execInContainer } from './container.js';

// A plausible application uid: an app runs as something like www-data, not as
// root, and its files belong to that user. Copies MUST keep belonging to it -
// cp -a cannot restore ownership without CAP_CHOWN and does NOT fail when it
// can't, it exits 0 having written root-owned files, and the app then silently
// loses access to its own data. Seeding as root would make that regression
// untestable: root-owned files are trivially "preserved" as root whether the
// capability is granted or not.
export const APP_UID = 33;
export const APP_GID = 33;

export const appId = (name) => `flux${name}_${name}`;
export const volumeRoot = (name) => `/mnt/appdata/flux-apps/${appId(name)}`;
export const volumeImage = (name) => `/mnt/appdata/${appId(name)}FLUXFSVOL`;

// The top folder of a volume is fixed: nothing is made, renamed or removed there,
// by root on the node either. What a suite puts on a volume goes in a folder of its
// own inside appdata, and a marker the app's container must not see goes in backup.
export const WORK = 'appdata/work';
/** A path inside the work folder, as the file API is asked for it. */
export const inWork = (relative = '') => (relative ? `${WORK}/${relative}` : WORK);
/** The work folder of an app's volume, on the node. */
export const workRoot = (name) => `${volumeRoot(name)}/${WORK}`;
const folderRoot = (folderId) => `/mnt/appdata/flux-apps/${folderId}`;
const folderImage = (folderId) => `/mnt/appdata/${folderId}FLUXFSVOL`;

// Single-quote for the shell. Fixture content is chosen by the suites, but a
// literal $ or backtick in one must stay a literal rather than becoming
// whatever the node's shell makes of it - that is the class of thing that makes
// a fixture quietly different from what the test says it is.
const sq = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

// execInContainer already runs a string through `sh -c`.
async function run(container, command, what) {
  const r = await execInContainer(container, command);
  if (r.exitCode !== 0) {
    throw new Error(`${what} failed (exit ${r.exitCode}): ${r.output}`);
  }
  return r.stdout;
}

/**
 * Takes a component's volume away for good: its image removed, then unmounted,
 * and its directory no longer immutable, so nothing on the node can mount it
 * again. The image goes first: the mount keeps the deleted image until it is
 * unmounted, so there is no moment at which the volume is unmounted and its
 * image still there for the node to mount again.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 */
export async function destroyFolderVolume(container, folderId) {
  const root = folderRoot(folderId);
  await run(container, `rm -f ${sq(folderImage(folderId))} && umount -l ${sq(root)} && chattr -i ${sq(root)}`, `destroy the volume of ${folderId}`);
}

/**
 * Unmounts a component's volume and leaves its image where it is, for the node to mount.
 * @param {object} container node container
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 */
export async function unmountForTheNodeToMount(container, folderId) {
  const root = folderRoot(folderId);
  await run(container, `umount -l ${sq(root)} && ! mountpoint -q ${sq(root)}`, `unmount the volume of ${folderId}`);
}

/**
 * A disk of the node's own, at `mountpoint`: an ext4 image on the node's volume,
 * mounted through a device-mapper device so it reads as a disk rather than a loop
 * mount. The image is made the first time and kept, so the same filesystem comes
 * back each time the disk is mounted. Device-mapper names are the host kernel's,
 * so each carries the node's hostname; the device goes with the disk's unmount.
 * @param {string} mountpoint Absolute path, e.g. /mnt/disk2.
 */
export async function mountDisk(container, mountpoint) {
  const img = `/mnt/appdata/disk-${mountpoint.replace(/\//g, '_')}.img`;
  await run(
    container,
    `mountpoint -q ${sq(mountpoint)} && exit 0; `
    + `[ -f ${sq(img)} ] || { truncate -s 512M ${sq(img)} && mkfs.ext4 -q -F ${sq(img)}; } && `
    + `mkdir -p ${sq(mountpoint)} && name="flux-$(hostname)-$(basename ${sq(mountpoint)})" && `
    + `loop="$(losetup -f --show ${sq(img)})" && `
    + `dmsetup create --noudevsync "$name" --table "0 $(blockdev --getsz "$loop") linear $loop 0" && `
    + 'dmsetup mknodes "$name" && '
    + `mount "/dev/mapper/$name" ${sq(mountpoint)} && dmsetup remove --deferred "$name" && losetup -d "$loop" && `
    + `findmnt -no SOURCE ${sq(mountpoint)} | grep -q '^/dev/mapper/'`,
    `mount a disk at ${mountpoint}`,
  );
}

/**
 * Unmounts a disk mountDisk mounted. Its image is kept.
 */
export async function unmountDisk(container, mountpoint) {
  await run(container, `umount ${sq(mountpoint)} && ! mountpoint -q ${sq(mountpoint)}`, `unmount the disk at ${mountpoint}`);
}

/**
 * Moves a component's volume image to `dir`, with its container stopped and its
 * volume unmounted first. The node's FluxOS must be down: nothing may mount the
 * volume again or start the container while the image moves.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @param {string} dir Absolute path of the directory the image moves to.
 */
export async function moveFolderImage(container, folderId, dir) {
  const image = folderImage(folderId);
  // eslint-disable-next-line no-use-before-define
  await unmountFolderVolume(container, folderId, image);
  await run(container, `mv ${sq(image)} ${sq(dir)}/ && [ -f ${sq(`${dir}/${folderId}FLUXFSVOL`)} ]`, `move the image of ${folderId} to ${dir}`);
}

/**
 * Unmounts a component's volume with its container stopped, leaving its image
 * where it is. The node's FluxOS must be down.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @param {string} image Absolute path of the component's image.
 */
export async function unmountFolderVolume(container, folderId, image) {
  const root = folderRoot(folderId);
  await run(container, `docker stop ${sq(folderId)} >/dev/null; umount -l ${sq(root)} && chattr -i ${sq(root)}`, `unmount the volume of ${folderId}`);
  await run(
    container,
    `for i in $(seq 1 60); do [ -z "$(losetup -j ${sq(image)})" ] && exit 0; sleep 1; done; losetup -j ${sq(image)}; exit 1`,
    `wait for the loop device to release the image of ${folderId}`,
  );
}

const BLOCK_SIZE = 'bs=$(dumpe2fs -h "$1" 2>/dev/null | sed -n "s/^Block size: *//p"); ';
const WIPE_SUPERBLOCK = 'dd if=/dev/zero of="$1" bs=1024 seek=1 count=1 conv=notrunc status=none';

/**
 * Damage to a volume's filesystem, by what repairs it. Each command is given the image as $1.
 * JOURNAL: e2fsck's repairs that lose nothing. SUPERBLOCK: its full repair alone, from the
 * superblock's copies. DESTROYED: nothing, as no filesystem is left. CUT_SHORT: nothing, as half
 * of the filesystem is gone with the end of its image. REFUSED: nothing here, as every copy of the
 * superblock is there and e2fsck accepts none: it fails, as it does when it is short of memory.
 * UNKNOWN_FEATURE: nothing here either, as e2fsck does not know a feature the filesystem carries.
 * The kernel knows the filesystem and does not mount it, so the repairs that lose nothing are tried
 * first, and fail. TALKATIVE: its full repair alone, which has something to say of each file seedManyFiles made, more
 * than a megabyte in all, and works for some twenty seconds. The first files made on the volume keep.
 */
export const FilesystemDamage = Object.freeze({
  JOURNAL: `${BLOCK_SIZE}`
    + 'j=$(debugfs -R "bmap <8> 0" "$1" 2>/dev/null | tail -1); [ "$j" -gt 0 ] && '
    + 'dd if=/dev/zero of="$1" bs="$bs" seek="$j" count=1 conv=notrunc status=none',
  SUPERBLOCK: WIPE_SUPERBLOCK,
  DESTROYED: 'dd if=/dev/zero of="$1" bs=1M count="$(( $(stat -c %s "$1") / 1048576 ))" conv=notrunc status=none',
  CUT_SHORT: 'truncate -s "$(( $(stat -c %s "$1") / 2 ))" "$1"',
  REFUSED: `${BLOCK_SIZE}for b in $(dumpe2fs "$1" 2>/dev/null | sed -n "s/.*Backup superblock at \\([0-9]*\\),.*/\\1/p"); do `
    + 'printf "\\100" | dd of="$1" bs=1 seek="$((b * bs + 99))" conv=notrunc status=none; done; '
    + `${WIPE_SUPERBLOCK}; e2fsck -f -n "$1" >/dev/null 2>&1; [ $? -eq 8 ]`,
  UNKNOWN_FEATURE: 'debugfs -w -R "set_super_value feature_incompat 0x40000000" "$1" >/dev/null 2>&1; '
    + '[ "$(blkid -c /dev/null -o value -s TYPE "$1")" = ext4 ] || exit 1; e2fsck -f -p "$1" >/dev/null 2>&1; [ $? -eq 8 ]',
  TALKATIVE: `${BLOCK_SIZE}table=$(dumpe2fs "$1" 2>/dev/null | sed -n "s/^ *Inode table at \\([0-9]*\\)-.*/\\1/p" | head -1); [ "$table" -gt 0 ] && `
    + 'dd if=/dev/urandom of="$1" bs="$bs" seek="$((table + 20))" count=2000 conv=notrunc status=none; '
    + `${WIPE_SUPERBLOCK}; cp --sparse=always "$1" "$1.trial"; said=$(e2fsck -f -y "$1.trial" 2>/dev/null | head -c 1048577 | wc -c); `
    + 'rm -f "$1.trial"; [ "$said" -gt 1048576 ]',
});

/**
 * Damages the filesystem of a component's volume, with its container stopped and the volume
 * unmounted first, and asserts that it no longer mounts. The node's FluxOS must be down, or it
 * mounts the volume again before it is damaged.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @param {string} damage One of FilesystemDamage.
 */
export async function damageFolderVolume(container, folderId, damage) {
  const image = folderImage(folderId);
  await unmountFolderVolume(container, folderId, image);
  await run(container, `sh -c ${sq(damage)} damage ${sq(image)}`, `damage the filesystem of ${folderId}`);
  const mounts = await execInContainer(container, `d=$(mktemp -d); mount -o loop,ro ${sq(image)} "$d" && umount "$d"; r=$?; rmdir "$d"; exit $r`);
  if (mounts.exitCode === 0) throw new Error(`damageFolderVolume: ${image} still mounts`);
}

const hiddenImage = (folderId) => `${folderImage(folderId)}.hidden`;

/**
 * Leaves a component's volume unmounted, with the node unable to tell whether its image is still
 * there, as over a disk that answers with errors: the image is moved aside and its path answers
 * ELOOP. The node keeps the app and tries again, until showFolderVolume. An unmount the node acts
 * on is made last, once the path no longer answers.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 */
export async function hideFolderVolume(container, folderId) {
  const root = folderRoot(folderId);
  const image = folderImage(folderId);
  await run(
    container,
    `mv ${sq(image)} ${sq(hiddenImage(folderId))} && ln -s ${sq(image)} ${sq(image)} && umount -l ${sq(root)} && chattr -i ${sq(root)}`,
    `hide the volume of ${folderId}`,
  );
  const read = await execInContainer(container, `cat ${sq(image)}`);
  if (!/symbolic links/i.test(read.output)) throw new Error(`hideFolderVolume: ${image} answers something other than ELOOP: ${read.output}`);
}

/**
 * Puts back the image hideFolderVolume moved aside, so the volume mounts again.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 */
export async function showFolderVolume(container, folderId) {
  const image = folderImage(folderId);
  await run(container, `mv -T ${sq(hiddenImage(folderId))} ${sq(image)} && blkid -p ${sq(image)}`, `show the volume of ${folderId}`);
}

/**
 * Deletes everything an app put on a volume that is not mounted, as a repair that lost the app's
 * directory leaves it: syncthing's marker and ignore file stay, unless `marker` is false.
 */
async function emptyImage(container, folderId, image, marker) {
  const left = await run(
    container,
    `d=$(mktemp -d) && mount -o loop ${sq(image)} "$d" && find "$d/appdata" -mindepth 1 -delete`
      + `${marker ? '' : ' && chattr -i "$d" && rm -rf "$d/.stfolder"'}`
      + ' && echo "files=$(find "$d/appdata" -mindepth 1 | wc -l) marker=$(test -d "$d/.stfolder" && echo yes || echo no)"; r=$?; umount "$d" && rmdir "$d"; exit $r',
    `empty the volume of ${folderId}`,
  );
  if (left.trim() !== `files=0 marker=${marker ? 'yes' : 'no'}`) throw new Error(`emptyImage: ${folderId} was left as ${left}`);
}

/**
 * emptyImage, of a volume hideFolderVolume moved aside.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @param {object} [options]
 * @param {boolean} [options.marker] Whether syncthing's marker stays.
 */
export async function emptyHiddenVolume(container, folderId, { marker = true } = {}) {
  await emptyImage(container, folderId, hiddenImage(folderId), marker);
}

/**
 * Unmounts a volume and empties it (emptyImage). The node's FluxOS must be down, or it mounts the
 * volume again first, and its containers stopped.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @param {object} [options]
 * @param {boolean} [options.marker] Whether syncthing's marker stays.
 */
export async function emptyUnmountedVolume(container, folderId, { marker = true } = {}) {
  await unmountFolderVolume(container, folderId, folderImage(folderId));
  await emptyImage(container, folderId, folderImage(folderId), marker);
}

/**
 * Damages the filesystem of a volume hideFolderVolume moved aside so that it does not mount and the
 * check FluxOS makes by itself repairs it, leaving out the files named: their inodes are cleared,
 * and the journal's. Asserts both, the repair on a copy.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @param {string[]} files Paths on the volume.
 */
export async function damageHiddenVolume(container, folderId, files = []) {
  const image = hiddenImage(folderId);
  const clear = [...files.map((file) => `clri /${file}`), 'clri <8>'].map((request) => `debugfs -w -R ${sq(request)} "$1" >/dev/null 2>&1`).join('; ');
  const check = 'd=$(mktemp -d); if mount -o loop "$1" "$d" 2>/dev/null; then umount "$d"; echo mounts; exit 1; fi; '
    + 'cp --sparse=always "$1" "$1.trial"; e2fsck -f -p "$1.trial" >/dev/null 2>&1; echo "check=$?"; mount -o loop "$1.trial" "$d"; shift; '
    + 'for f in "$@"; do test -e "$d/$f" && echo "kept $f"; done; umount "$d"; rmdir "$d"';
  const seen = await run(container, `sh -c ${sq(`${clear}; ${check}`)} damage ${sq(image)} ${files.map(sq).join(' ')}; rm -f ${sq(`${image}.trial`)}`, `damage the volume of ${folderId}`);
  if (seen.trim() !== 'check=1') throw new Error(`damageHiddenVolume: ${folderId}: ${seen}`);
}

/**
 * destroyFolderVolume for an app whose one component shares its name.
 */
export async function destroyVolume(container, name) {
  await destroyFolderVolume(container, appId(name));
}

/**
 * Makes a directory take, lose and rename no entry, as root or anyone else, until the
 * returned function is called. Syncthing goes on running and stays connected: what it
 * would put there or remove from there is left undone.
 * @param {string} container
 * @param {string} dir
 * @returns {Promise<function(): Promise<void>>}
 */
export async function fixEntries(container, dir) {
  await run(container, `test -d ${sq(dir)} && chattr +i ${sq(dir)}`, `fix the entries of ${dir}`);
  return async () => { await run(container, `chattr -i ${sq(dir)}`, `let ${dir} take entries again`); };
}

/**
 * uid:gid of a path, as seen on the node. Follows nothing.
 */
export async function ownerOf(container, path) {
  return (await run(container, `stat -c '%u:%g' ${sq(path)}`, `stat ${path}`)).trim();
}

/**
 * Every path under `root`, relative to it, sorted. The shape a round-trip
 * assertion compares.
 */
export async function treeOf(container, root) {
  const out = await run(container, `cd ${sq(root)} && find . | sort`, `list ${root}`);
  return out.trim().split('\n').filter((line) => line && line !== '.');
}

// A staging entry, in either layout: a child of the `.flux-op` directory, or a
// `.flux-op-<uuid>` left at the volume root by a release before that directory
// existed.
//
// Stated once because a substring test on `.flux-op-` now answers neither
// question. It matches nothing under the directory, so an assertion that
// staging was reclaimed passes whatever the reclaim did - and it matches
// `.flux-op-backups`, which is a name the owner is entitled to and which the
// sweep deliberately leaves alone.
//
// The bare `.flux-op` directory is not an entry: it is expected to exist, and a
// reclaim that emptied it did its job.
const STAGING_OPERATION_ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const LEGACY_STAGING = new RegExp(`(^|/)\\.flux-op-${STAGING_OPERATION_ID}(/|$)`);

export function isStagingPath(relativePath) {
  return relativePath.includes('/.flux-op/') || LEGACY_STAGING.test(relativePath);
}

/** The staging entries in a treeOf() listing, in either layout. */
export function stagingEntries(tree) {
  return tree.filter(isStagingPath);
}

/**
 * Contents of a file, for asserting a copy really carried the bytes.
 */
export async function contentOf(container, path) {
  return run(container, `cat ${sq(path)}`, `read ${path}`);
}

export async function exists(container, path) {
  const r = await execInContainer(container, `test -e ${sq(path)}`);
  return r.exitCode === 0;
}

/**
 * Whether a path is a symlink, which `exists` cannot tell you about a dangling
 * one - and a dangling link is exactly what a containment test plants.
 */
export async function isSymlink(container, path) {
  const r = await execInContainer(container, `test -L ${sq(path)}`);
  return r.exitCode === 0;
}

// A component's volume, by its folder id: flux<component>_<app>.
export const folderVolumeRoot = folderRoot;
export const folderVolumeImage = folderImage;

/**
 * Writes one file on a component's volume, in one of the folders at its top. In
 * `backup` it is beside appdata: the container does not see it, no folder syncs
 * it, and it goes only with the volume.
 * @param {object} container node container
 * @param {string} folderId the component's identifier, flux<component>_<app>
 * @param {string} relative path under the volume root, inside one of its folders
 * @param {string} content
 * @returns {Promise<string>} the file's path on the node
 */
export async function seedFolderFile(container, folderId, relative, content) {
  const target = `${folderRoot(folderId)}/${relative}`;
  await run(container, `mkdir -p "$(dirname ${sq(target)})" && printf '%s' ${sq(content)} > ${sq(target)}`, `seed ${target}`);
  const written = await run(container, `cat ${sq(target)}`, `read ${target}`);
  if (written !== content) throw new Error(`seedFolderFile: ${target} holds '${written}', not '${content}'`);
  return target;
}

/**
 * Makes empty files under a component's appdata/many, for a repair that has a line to say of each.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @param {number} count
 */
export async function seedManyFiles(container, folderId, count) {
  const dir = `${folderRoot(folderId)}/appdata/many`;
  await run(container, `mkdir ${sq(dir)} && cd ${sq(dir)} && seq ${Number(count)} | xargs touch`, `make ${count} files in ${dir}`);
  const made = Number(await run(container, `ls ${sq(dir)} | wc -l`, `count ${dir}`));
  if (made !== count) throw new Error(`seedManyFiles: ${dir} holds ${made} files, not ${count}`);
}

// A pattern for the command line of the full repair of a file or device, which does not match a command
// line it stands in: FluxOS repairs no image that a running e2fsck names, and would take the search for one.
const repairOn = (target) => `[e]2fsck -f -y ${target}`;

/**
 * Freezes the full repair of a component's volume once it is at work, and leaves it frozen: like
 * one waiting on a disk that does not answer, it does nothing and does not end when it is asked to.
 * Started before the repair is; resolves once one is frozen. At work is having written: e2fsck opens
 * a device more than once as it starts, and has it to itself from the last of those on, before it
 * writes anything. The repair has to last long enough to
 * be caught: FilesystemDamage.TALKATIVE.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @returns {Promise<string>} What the repair runs on: a loop device of the image, or the image itself.
 */
export async function freezeRepair(container, folderId) {
  const image = sq(folderImage(folderId));
  const target = await run(
    container,
    `end=$(( $(date +%s) + 240 )); while [ $(date +%s) -lt $end ]; do for t in ${image} $(losetup -j ${image} | cut -d: -f1); do `
    + `for p in $(pgrep -x -f "${repairOn('$t')}"); do w=$(sed -n "s/^wchar: //p" /proc/$p/io 2>/dev/null); `
    + '[ "${w:-0}" -ge 4096 ] && kill -STOP $p && echo "$t" && exit 0; done; done; sleep 0.05; done; exit 1',
    `freeze the repair of ${folderId}`,
  );
  return target.trim();
}

/**
 * @param {string} target As freezeRepair gave it.
 * @returns {Promise<boolean>} Whether the repair is there, frozen or not.
 */
export async function repairIsThere(container, target) {
  return (await execInContainer(container, `pgrep -x -f ${sq(repairOn(target))}`)).exitCode === 0;
}

/** Ends a repair freezeRepair froze. */
export async function endFrozenRepair(container, target) {
  await execInContainer(container, `pkill -KILL -x -f ${sq(repairOn(target))}`);
}

const CHECKS_HELD = '/run/flux-e2e-checks-held';
const REPAIRS_REFUSED = '/run/flux-e2e-repairs-refused';

// Puts a script before a node's e2fsck that waits while CHECKS_HELD is there, and ends a full repair
// at once while REPAIRS_REFUSED is. Otherwise it is the node's own e2fsck, with the arguments given.
async function steerE2fsck(container, flag, what) {
  const script = `#!/bin/bash\nwhile [ -e ${CHECKS_HELD} ]; do sleep 0.2; done\n`
    + `case " $* " in *" -y "*) [ -e ${REPAIRS_REFUSED} ] && exit 8;; esac\nexec -a e2fsck "$0.real" "$@"\n`;
  await run(
    container,
    `touch ${flag}; tool=$(readlink -f "$(command -v e2fsck)"); [ -e "$tool.real" ] || { mv "$tool" "$tool.real" && printf ${sq(script)} > "$tool" && chmod 755 "$tool"; }`,
    what,
  );
}

/**
 * Has every e2fsck started on a node from now on wait, before it reads anything, until
 * releaseFilesystemChecks: a check of a volume that takes longer than the case can.
 * @param {object} container node container
 */
export async function holdFilesystemChecks(container) {
  await steerE2fsck(container, CHECKS_HELD, 'hold the node\'s filesystem checks');
}

/**
 * Has every full repair started on a node from now on end with the exit status of one short of
 * memory, before it reads anything, until allowFullRepairs. Other checks run.
 * @param {object} container node container
 */
export async function refuseFullRepairs(container) {
  await steerE2fsck(container, REPAIRS_REFUSED, 'refuse the node\'s full repairs');
}

/** Lets the full repairs refuseFullRepairs refuses be made. */
export async function allowFullRepairs(container) {
  await run(container, `rm -f ${REPAIRS_REFUSED}`, 'allow the node\'s full repairs');
}

/** @returns {Promise<boolean>} Whether a check holdFilesystemChecks holds is waiting on the node. */
export async function filesystemCheckWaits(container) {
  return (await execInContainer(container, `[ -e ${CHECKS_HELD} ] && pgrep -f "[b]in/e2fsck -f -p"`)).exitCode === 0;
}

/** Lets the checks holdFilesystemChecks holds go on, and those after them start at once. */
export async function releaseFilesystemChecks(container) {
  await run(container, `rm -f ${CHECKS_HELD}`, 'release the node\'s filesystem checks');
}

/**
 * Tries to mount a component's volume beside whatever has it, from the first copy of its
 * superblock, as its own is not written before a repair ends, and unmounts it again.
 * @param {string} folderId The component's identifier, flux<component>_<app>.
 * @returns {Promise<{mounted: boolean, output: string}>}
 */
export async function tryMountFromCopy(container, folderId) {
  const tried = await execInContainer(
    container,
    `d=$(mktemp -d); mount -o loop,ro,noload,sb=131072 ${sq(folderImage(folderId))} "$d"; r=$?; [ $r -eq 0 ] && umount "$d"; rmdir "$d"; exit $r`,
  );
  return { mounted: tried.exitCode === 0, output: tried.output };
}

/**
 * Seed a tree in the work folder of an app's volume, owned by an ordinary
 * application user.
 *
 * @param {object} container node container
 * @param {string} name app name
 * @param {Object<string, string>} files path under the work folder -> contents
 * @returns {Promise<string>} the work folder the files were written under
 */
export async function seedVolumeTree(container, name, files) {
  const root = workRoot(name);
  const paths = Object.keys(files);

  for (const relative of paths) {
    const target = sq(`${root}/${relative}`);
    // eslint-disable-next-line no-await-in-loop
    await run(container, `mkdir -p "$(dirname ${target})" && printf '%s' ${sq(files[relative])} > ${target}`, `seed ${relative}`);
  }

  // The top-level entries the caller named, chowned recursively. Doing this
  // after the writes rather than per-file keeps the directories created along
  // the way from being missed.
  const tops = [...new Set(paths.map((p) => p.split('/')[0]))];
  await run(container, `chown -R ${APP_UID}:${APP_GID} ${tops.map((t) => sq(`${root}/${t}`)).join(' ')}`, 'chown the seeded tree');

  // Assert the fixture IS what the tests are about to rely on. If the harness
  // ever runs as something that cannot chown, every ownership assertion below
  // would otherwise pass by comparing root to root.
  for (const relative of paths) {
    // eslint-disable-next-line no-await-in-loop
    const owner = await ownerOf(container, `${root}/${relative}`);
    if (owner !== `${APP_UID}:${APP_GID}`) {
      throw new Error(`seedVolumeTree: ${relative} is owned by ${owner}, not ${APP_UID}:${APP_GID} - the ownership assertions would be meaningless`);
    }
  }

  return root;
}

/**
 * Clear everything a test put on the volume: the work folder, made again empty
 * and the application user's, what the backup folder holds, and what a file
 * operation left staged. The app's own files in appdata are left, so the running
 * container is undisturbed.
 *
 * Names nothing inside those: listing what to delete means a test that leaves
 * something unexpected - a marker, an archive named after a case that was
 * renamed - silently carries it into the next one.
 */
export async function resetVolume(container, name) {
  const root = volumeRoot(name);
  const work = workRoot(name);
  await run(
    container,
    `rm -rf ${sq(work)} && mkdir -p ${sq(work)} && chown ${APP_UID}:${APP_GID} ${sq(work)} `
    + `&& find ${sq(`${root}/backup`)} ${sq(`${root}/.flux-op`)} -mindepth 1 -delete`,
    `reset ${root}`,
  );
}

/**
 * Seed one large file, owned by the application user.
 *
 * For the byte-progress assertions: the figure is read by a ticker while the
 * operation runs, and there is deliberately no final measurement - a walk still
 * in flight when the operation ends is discarded rather than landed on a job
 * already marked Succeeded. So an operation that finishes inside a single tick
 * reports no figure at all, and only a source big enough to span several ticks
 * can show one advancing.
 *
 * @param {number} megabytes
 */
export async function seedLargeFile(container, name, relative, megabytes) {
  const root = workRoot(name);
  const path = `${root}/${relative}`;
  await run(
    container,
    `mkdir -p "$(dirname ${sq(path)})" && dd if=/dev/urandom of=${sq(path)} bs=1M count=${megabytes} 2>/dev/null && chown ${APP_UID}:${APP_GID} ${sq(path)}`,
    `seed ${megabytes}MB at ${relative}`,
  );

  const size = parseInt(await run(container, `stat -c '%s' ${sq(path)}`, `size ${relative}`), 10);
  const expected = megabytes * 1024 * 1024;
  if (size !== expected) {
    throw new Error(`seedLargeFile: ${relative} is ${size} bytes, not ${expected}`);
  }
  return size;
}

/**
 * Plant a symlink in the work folder of the volume and assert it really is one.
 *
 * `tar -czhf` and `zip` without -y both dereference, so a fixture built with
 * either contains a regular file and a containment test built on it proves
 * nothing.
 */
export async function seedSymlink(container, name, relative, target) {
  const root = workRoot(name);
  const path = `${root}/${relative}`;
  await run(container, `mkdir -p "$(dirname ${sq(path)})" && ln -sfn ${sq(target)} ${sq(path)}`, `link ${relative}`);

  if (!await isSymlink(container, path)) {
    throw new Error(`seedSymlink: ${relative} is not a symlink`);
  }
  const readBack = (await run(container, `readlink ${sq(path)}`, `readlink ${relative}`)).trim();
  if (readBack !== target) {
    throw new Error(`seedSymlink: ${relative} points at ${readBack}, not ${target}`);
  }
  return path;
}

const APP_DISK = '/mnt/appdata';
const APP_DISK_FILLER = `${APP_DISK}/.filler`;
const GIB = 1024 ** 3;

/**
 * Bytes an unprivileged writer can still use on a node's app disk, as FluxOS reads it.
 * @returns {Promise<number>}
 */
export async function appDiskFree(container) {
  return Number((await run(container, `stat -f -c '%a %S' ${APP_DISK} | awk '{printf "%d", $1 * $2}'`, 'read the app disk\'s free space')).trim());
}

/**
 * Fills a node's app disk (createTestEnv appDiskGib) with a file of its own, so what is
 * left free to a writer is `leaveGib` GiB, as on a node whose disk holds other data. Asserts
 * what is left, to within a GiB.
 * @returns {Promise<number>} the bytes left free
 */
export async function fillAppDisk(container, leaveGib) {
  // The last mount listed is the one the path shows: the disk is mounted over the node's volume.
  const source = (await run(container, `findmnt -n -o SOURCE ${APP_DISK} | tail -n1`, 'read what the app disk is')).trim();
  if (!/^\/dev\/mapper\/flux-.*-appdisk$/.test(source)) throw new Error(`the app disk of this node is ${source}, not a disk of its own: give it appDiskGib`);
  await run(container, `rm -f ${APP_DISK_FILLER}`, 'remove an earlier filler');
  const fill = (await appDiskFree(container)) - leaveGib * GIB;
  if (fill > 0) await run(container, `fallocate -l ${fill} ${APP_DISK_FILLER}`, 'fill the app disk');
  const left = await appDiskFree(container);
  if (Math.abs(left - leaveGib * GIB) > GIB) throw new Error(`the app disk has ${left} bytes free, not about ${leaveGib} GiB`);
  return left;
}

/** Removes what fillAppDisk wrote. */
export async function emptyAppDisk(container) {
  await run(container, `rm -f ${APP_DISK_FILLER}`, 'empty the app disk');
}
