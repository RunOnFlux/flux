const fs = require('fs').promises;
const config = require('config');
const path = require('node:path');
const crypto = require('node:crypto');
const dockerService = require('../dockerService');
const deviceHelper = require('../deviceHelper');
const serviceHelper = require('../serviceHelper');
const mountParser = require('./mountParser');
const { requirePlainMountSources } = require('./plainPaths');
const volumeTopLevel = require('../appSystem/volumeTopLevel');
const fileMounts = require('../appSystem/fileMounts');
const { FILE_MOUNTS_FOLDER } = require('../appSystem/volumeReservedNames');
const appsRuntimeState = require('../appManagement/appsRuntimeState');
const appTamperingDetectionService = require('../appTamperingDetectionService');
const log = require('../../lib/log');
const fluxEventBus = require('./fluxEventBus');
const mountedAnew = require('../appMonitoring/mountedAnew');
const volumeTurn = require('./volumeTurn');
const {
  appsFolder, appVolumesPath, legacyAppVolumesPath, volumeShrinkPath, volumeLookPath, APP_VOLUME_MOUNT_OPTIONS,
} = require('./appConstants');

/**
 * The unit node capacity is counted in, which is the unit it is spent in:
 * `fallocate -l <n>G` takes 1024^3 bytes per unit, so this is what an app's
 * `hdd` actually costs the filesystem.
 */
const BYTES_PER_GIB = 1024 ** 3;

/**
 * Filesystems no app volume belongs on, whatever room they report free.
 *
 * tmpfs, ramfs and devtmpfs hold their contents in memory and lose them at a
 * reboot. overlay and squashfs are not that - an overlay's upper layer is on
 * disk and squashfs is a read-only image - but both belong to something else:
 * an overlay is a container's own writable layer, and a squashfs cannot be
 * written to at all.
 */
const UNUSABLE_FSTYPES = new Set(['tmpfs', 'ramfs', 'devtmpfs', 'overlay', 'squashfs']);

/**
 * Filesystems whose bytes are on another machine. `fallocate` is unsupported on
 * CIFS and on NFSv3, so an image cannot be created on one at all, and where it
 * can the app's data is hostage to a share that can go away while the node
 * keeps running.
 *
 * `findmnt --real` excludes libmount's pseudo filesystems and nothing else, so
 * most of these arrive in the mount table looking like any local disk. A few
 * are on that list too and never arrive; they are named here anyway, because
 * which entries libmount carries is its business and not a thing to depend on.
 */
const REMOTE_FSTYPES = new Set(['nfs', 'nfs4', 'cifs', 'smb3', 'smbfs',
  'afs', 'ncpfs', 'ceph', 'glusterfs', 'lustre', 'gpfs', 'beegfs',
  'virtiofs', '9p']);

/**
 * Filesystems an image is not PLACED on, though one already sitting on any of
 * them is still found.
 *
 * A volume is created with `fallocate` and loop-mounted with an ext4 inside
 * it. `vfat` and `msdos` cap a file at 4 GiB, under the size of most volumes;
 * for the rest that sequence is not established on anything the fleet runs,
 * and `fuseblk` does not even name the driver it would go through - ntfs-3g
 * and exfat-fuse both arrive under it. `createAppVolume` takes one candidate
 * and never falls back, so a filesystem that cannot carry the sequence fails
 * the install outright rather than costing the node a disk.
 */
const UNPLACEABLE_FSTYPES = new Set(['vfat', 'msdos', 'exfat', 'ntfs', 'ntfs3', 'fuseblk']);

/**
 * Where a container runtime keeps the filesystems it owns.
 *
 * A runtime mounts each container's root under its own data directory, and on
 * a storage driver that uses real filesystems - ZFS, btrfs - those mounts are
 * indistinguishable from a disk by fstype alone. An image placed in one lands
 * inside somebody else's container, and is destroyed with it; an image LOOKED
 * FOR in one can be answered by a file the container's owner put there.
 *
 * Neither belongs to this node to use, on any filesystem, so the rule is not
 * about ZFS - it is that a runtime's storage is the runtime's.
 *
 * What is UNDER the directory, never the directory itself: an operator giving
 * docker its own disk mounts it at exactly this path, and that disk is an
 * ordinary one to place on. Nothing a container owns reaches the root of the
 * data directory - only the runtime writes there.
 */
const RUNTIME_DATA_DIRS = ['/var/lib/docker', '/var/lib/containerd', '/var/lib/lxd',
  '/var/snap/lxd/common/lxd', '/var/lib/kubelet', '/dat/var/lib/docker'];

/**
 * A mount row in the unit an app's storage is spent in.
 *
 * Whole GiB, because `createAppVolume` allocates with `fallocate -l <hdd>G`
 * and util-linux reads a bare `G` as 1024^3. Room worth exactly twenty of
 * those has to read as 20, and twenty decimal GB has to read as less, or a
 * node admits an app it is 7.4% short for and finds out at ENOSPC.
 *
 * @param {object} volume One mount row from deviceHelper.
 * @returns {{filesystem: string, mount: string, size: number, used: number,
 *   available: number}} The same mount, in whole GiB.
 */
function inGib(volume) {
  return {
    filesystem: volume.source,
    mount: volume.target,
    size: Math.round(volume.sizeBytes / BYTES_PER_GIB),
    used: Math.round(volume.usedBytes / BYTES_PER_GIB),
    available: Math.round(volume.availableBytes / BYTES_PER_GIB),
  };
}

/**
 * One row per device.
 *
 * `findmnt` names a bind mount and a btrfs subvolume `<device>[<subpath>]`, so
 * a single disk is reported once per bind - in a containerised FluxOS that is
 * `/etc/hostname`, `/etc/hosts` and `/etc/resolv.conf` beside the data volume,
 * four views of one disk reporting its free space four times.
 *
 * Which view survives is an arbitrary tie-break on the shortest target. They
 * are views of one disk, so they agree on every number; all it settles is the
 * directory an image is written into, and the mount table says nothing about
 * which of two directories on a disk was meant for one.
 *
 * Device identity is not filesystem identity. ZFS names each dataset in a pool
 * separately while every one of them reports the pool's free space, so a pool
 * arrives here as one row per dataset and leaves that way. What each row has
 * USED is its own and adds up across rows; what it has FREE may belong to
 * another row too, and does not.
 *
 * @param {Array<object>} rows Mount rows from deviceHelper.
 * @returns {Array<object>} One row per distinct device.
 */
function oneRowPerDevice(rows) {
  const byDevice = new Map();
  rows.forEach((row) => {
    const device = String(row.source).split('[')[0];
    const held = byDevice.get(device);
    if (!held || row.target.length < held.target.length) byDevice.set(device, row);
  });
  return Array.from(byDevice.values());
}

/**
 * Whether an image may be FOUND on this filesystem: is it this machine's
 * storage, in a place one may sit.
 *
 * Location and ownership only. The filesystem's TYPE is not asked, because an
 * image already written to a disk is readable whatever the disk is formatted
 * as, and an earlier release placed images by source alone. Narrowing a search
 * by type reports those images missing, which is a tampering event against the
 * operator and an orphan on the disk.
 *
 * `findmnt --real` has already dropped the pseudo filesystems and a container's
 * own overlay, so what is left to exclude is storage on another machine, the
 * boot disk, and the app volumes this node has already placed: an app's image
 * is carved out of one of these filesystems, so counting it counts the same
 * bytes twice. A loop mount IS such an image - except at the root, where a loop
 * is the host disk itself.
 *
 * @param {object} mount One mount row from deviceHelper.
 * @returns {boolean} True when an image may be looked for on the filesystem.
 */
function isSearchableFilesystem(mount) {
  const fstype = String(mount.fstype || '');
  if (UNUSABLE_FSTYPES.has(fstype)) return false;
  // A fuse type names the driver rather than the backing, and the drivers that
  // reach across a network are open-ended: gluster and sshfs arrive as
  // `fuse.glusterfs` and `fuse.sshfs`, the object stores as `fuse.rclone`,
  // `fuse.s3fs`, `fuse.gcsfuse`. A bare `fuse` is on libmount's pseudofs list
  // and never survives `findmnt --real`, so there is nothing here to test it
  // for. A local fuse pool loses nothing by the rule: the disks it pools are
  // mounted in their own right. `fuseblk` is the block-backed form and IS this
  // machine's storage, so it is searched - it is only refused a new image.
  if (REMOTE_FSTYPES.has(fstype) || fstype.startsWith('fuse.')) return false;
  if (mount.target === '/boot' || mount.target.startsWith('/boot/')) return false;
  const device = String(mount.source).split('[')[0];
  if (device.startsWith('/dev/loop') && mount.target !== '/') return false;
  // Strict descendants of each, never the directory itself: a runtime owns
  // what it mounts underneath its data directory, while the directory may be a
  // disk an operator gave it, and an app's volume is mounted at
  // <appsFolder>/<appId> while the folder itself is ordinary. An image sits at
  // <appId>FLUXFSVOL, which collides with no mount point.
  if (RUNTIME_DATA_DIRS.some((dir) => mount.target.startsWith(`${dir}/`))) return false;
  const appsRoot = appsFolder.replace(/\/+$/, '');
  return !mount.target.startsWith(`${appsRoot}/`);
}

/**
 * Whether an image may be PUT on this filesystem.
 *
 * Everywhere one may be found, less the types that cannot carry a new one.
 * The narrower question, and the one that must never be asked of a search:
 * a type refused here still holds every image an earlier release placed on it.
 *
 * @param {object} mount One mount row from deviceHelper.
 * @returns {boolean} True when an image may be created on the filesystem.
 */
function isHostFilesystem(mount) {
  if (!isSearchableFilesystem(mount)) return false;
  return !UNPLACEABLE_FSTYPES.has(String(mount.fstype || ''));
}

/**
 * The mount a path resolves through: the last row listed at that exact target.
 *
 * @param {string} target Absolute path of a mount point.
 * @param {Array<object>} mounts Mount rows, in mount table order.
 * @returns {object|null} The visible row, or null when nothing is mounted there.
 */
function visibleMountAt(target, mounts) {
  const at = String(target).replace(/\/+$/, '');
  const stack = mounts.filter((mount) => String(mount.target).replace(/\/+$/, '') === at);
  return stack.length ? stack[stack.length - 1] : null;
}

/**
 * Whether a FLUXFSVOL image can be created in this mount.
 *
 * The image is a file written into the mount point, so the mount point has to
 * be a directory and has to be writable. A device cannot answer either.
 *
 * A row with another mount stacked over it answers for a filesystem the path
 * no longer reaches - neither its `ro` flag nor its free space describes what
 * a write there would do - so only the mount a path resolves through is a
 * candidate. Asked of every mount the kernel holds and not of the block-backed
 * ones alone, because a tmpfs laid over a disk is the case that turns a
 * multi-gigabyte image into RAM the app loses at the next restart.
 *
 * @param {object} mount One mount row from deviceHelper.
 * @param {Array<object>} allMounts Every mount, in mount table order.
 * @returns {Promise<boolean>} True when an image can be written there.
 */
async function canHoldAppVolume(mount, allMounts) {
  const visible = visibleMountAt(mount.target, allMounts);
  // Only ever used to REFUSE: a candidate reaches here from the block-backed
  // table, so nothing this list contains can promote one. When no row at the
  // target names this mount's source the comparison has nothing to say and
  // the candidate is left to the rules below. Abstaining that way keeps the
  // disk; abstaining the other way would refuse EVERY disk the moment the two
  // readings disagreed about how to spell a source, and a node that can place
  // nothing is a worse answer than one that placed where it always has.
  if (visible && visible.source !== mount.source) return false;
  if (mount.readOnly) return false;
  const stats = await fs.stat(mount.target).catch(() => null);
  return Boolean(stats && stats.isDirectory());
}

/**
 * The filesystems an app's FLUXFSVOL image may be placed on, most free space
 * first, one row per filesystem, sized in whole GiB.
 *
 * Ranked rather than merely listed, because the caller takes the first that
 * fits: ordering by free space makes that the emptiest disk, where mount-table
 * order would make it whichever the kernel happened to report first.
 *
 * Deduplicated after the write check and not before, so a disk is not lost to a
 * bind of it that happens to be a file.
 *
 * @returns {Promise<Array<{filesystem: string, mount: string, size: number,
 *   used: number, available: number}>>}
 */
async function placementVolumesInGib() {
  const mounts = await deviceHelper.listMountedFilesystems();
  // Every mount, for the shadowing question alone: what a write to a candidate
  // actually lands on is whatever the kernel resolves that path through, which
  // need not be block-backed and so need not appear above.
  // Throws with the reading above rather than falling back to it: answering
  // the shadowing question from the block-backed table is answering it from
  // the one table that cannot show a pseudo mount, which is the case the
  // question exists for. A caller must no more read "nothing is stacked here"
  // out of a table it did not get than it may read "no disks" as "no space".
  const allMounts = await deviceHelper.listAllMounts();
  const hosts = mounts.filter(isHostFilesystem);
  const writable = [];
  for (const mount of hosts) {
    // eslint-disable-next-line no-await-in-loop
    if (await canHoldAppVolume(mount, allMounts)) writable.push(mount);
  }
  // A filesystem the node may use and cannot write to is worth a line: the
  // caller's only other output is "No useable volume found", which names
  // nothing, and a disk lost to a traversal denied or a path answering EIO
  // otherwise looks exactly like a disk the node never had.
  if (writable.length !== hosts.length) {
    const refused = hosts.filter((mount) => !writable.includes(mount)).map((mount) => mount.target);
    log.info(`placementVolumesInGib - not a writable directory this node reaches, so not offered: ${refused.join(', ')}`);
  }
  return oneRowPerDevice(writable)
    .sort((a, b) => b.availableBytes - a.availableBytes)
    .map(inGib);
}

/**
 * The mounts an app's FLUXFSVOL image may be found on.
 *
 * Where an image may be FOUND, which is a wider question than where one may be
 * PUT: an image on a filesystem that has since come up read-only is still
 * perfectly readable, and refusing to look there reports it missing. Placement
 * asks the write question; this asks only containment.
 *
 * The root is left out because an image the root hosts is written to the
 * appvolumes directory instead, which callers search separately.
 *
 * Not deduplicated: two directories on one disk are two places an image can
 * sit, and a search that visited only one of them would miss it.
 *
 * @returns {Promise<Array<object>>} mount rows from deviceHelper
 */
async function eligibleHostMounts(mounts = null) {
  const listed = mounts || await deviceHelper.listMountedFilesystems();
  return listed.filter((mount) => isSearchableFilesystem(mount) && mount.target !== '/');
}

/**
 * Whether the filesystem holding a path is mounted read-only.
 *
 * The deepest mount whose target the path sits under is the one holding it: a
 * path can be under several, and only the deepest describes the filesystem the
 * bytes are actually on.
 *
 * THROWS when the mount table cannot be read. This gates whether a volume is
 * mounted at all, and "no row says read-only" is a fact only once every row
 * has been seen - a table that did not arrive has not established that the
 * disk is writable, and answering false would start a container over a volume
 * it cannot write to.
 * @param {string} target Absolute path.
 * @returns {Promise<boolean>} True when that filesystem is mounted `ro`.
 * @throws When the mount table cannot be read.
 */
async function isOnReadOnlyFilesystem(target) {
  // Every mount, not the block-backed ones alone. This decides a REFUSAL, and
  // what a path resolves through need not be block-backed - `--real` drops
  // exactly the filesystems that answer differently from the disk beneath
  // them, which is why placement asks the full table for the same question.
  const mounts = await deviceHelper.listAllMounts();
  const holders = mounts.filter((mount) => {
    const at = String(mount.target).replace(/\/+$/, '');
    return target === at || target.startsWith(`${at}/`);
  });
  if (!holders.length) return false;
  // Holders of equal length are the same path, i.e. mounts stacked on it, and
  // findmnt lists them in mountinfo order where the last one is what the
  // kernel resolves through. So equality takes the later row.
  const deepest = holders.reduce((a, b) => (b.target.length >= a.target.length ? b : a));
  return Boolean(deepest.readOnly);
}

/**
 * What is mounted, from one read of /proc/self/mountinfo, for a caller that asks
 * about many paths in one go.
 * @returns {Promise<(function(string): boolean)|null>} Whether a path had a
 *   filesystem mounted on it at the read; null when the read failed.
 */
async function readMounts() {
  const mountinfo = await fs.readFile('/proc/self/mountinfo', 'utf8').catch(() => null);
  if (mountinfo === null) return null;
  // field 5 of each mountinfo line is the mount point, with space/tab/newline/
  // backslash octal-escaped
  const unescapeMount = (s) => s.replace(/\\(\d{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
  const mountPoints = new Set(mountinfo.split('\n')
    .map((line) => line.split(' '))
    .filter((fields) => fields.length > 4)
    .map((fields) => unescapeMount(fields[4])));
  return (dirPath) => mountPoints.has(path.resolve(dirPath));
}

/**
 * Whether a path currently has a filesystem mounted on it. Reads
 * /proc/self/mountinfo - one silent file read instead of forking
 * mountpoint(1), so callers can probe freely without process-spawn cost or
 * log noise. Falls back to the mountpoint binary if the read fails.
 * @param {string} dirPath Directory path to check.
 * @returns {Promise<boolean>} True if the path is a mountpoint.
 */
async function isPathMounted(dirPath) {
  const mounted = await readMounts();
  if (mounted === null) {
    const result = await serviceHelper.runCommand('mountpoint', { params: ['-q', dirPath], logError: false });
    return !result.error;
  }
  return mounted(dirPath);
}

/**
 * The image path this node recorded when it created the volume, and the
 * filesystem UUID it gave it.
 *
 * FluxOS chooses where an image goes, so it is the authority on where one is.
 * A search of the filesystem is not: it matches on a filename anything on the
 * node can write, which is why every place something else might write has to
 * be excluded by hand. A recorded path is looked up, and a recorded UUID says
 * the file found there is the one this node made.
 *
 * Lives on the component's runtime-state document, which is node-local and
 * already keyed per component - the grain a volume has. The installed-apps row
 * is the owner's signed specification and holds nothing this node observed.
 *
 * @param {string} identifier Component identifier or docker app id.
 * @returns {Promise<{path: string, fsUuid: string|null, hostFilesystem: string|null}|null>} Null when this
 *   node recorded no image.
 * @throws When the record cannot be read.
 */
async function recordedVolumeImage(identifier) {
  return appsRuntimeState.getVolumeImage(identifier);
}

/**
 * Records where this node put a component's image and what it stamped it with.
 *
 * Best effort where nothing is recorded yet: a volume that exists and cannot
 * be written down is still a working volume, and the fallback search still
 * finds it. Failing a mount over the bookkeeping would make the record more
 * load-bearing than the thing it describes.
 *
 * It is NOT best effort where a record already exists and this one supersedes
 * it - see recordNewVolumeImage. A stamp left describing an image that has
 * been replaced refuses the volume that is actually there, for good.
 *
 * @param {string} identifier Component identifier or docker app id.
 * @param {string} volumeFile Absolute path of the image.
 * @param {string|null} fsUuid Filesystem UUID inside the image.
 */
async function recordVolumeImage(identifier, volumeFile, fsUuid) {
  const hostFilesystem = await hostFilesystemOf(volumeFile);
  await appsRuntimeState.setVolumeImage(identifier, volumeFile, fsUuid, hostFilesystem).catch((error) => {
    log.warn(`recordVolumeImage - could not record ${volumeFile} for ${identifier}: ${error.message}`);
  });
}

/**
 * Records the image a fresh volume was just created as, and throws when it
 * cannot.
 *
 * Creating a volume reformats it under a new stamp, so any record naming the
 * old one now describes an image that no longer exists. Left there it refuses
 * the new volume at every mount, deferring the app for good and recording a
 * tampering event against the operator on every boot - and nothing repairs it,
 * because nothing else writes this. The install is failed instead, where it
 * still rolls back.
 *
 * @param {string} identifier Component identifier or docker app id.
 * @param {string} volumeFile Absolute path of the image.
 * @param {string} fsUuid Filesystem UUID the image was created with.
 * @throws when the record cannot be written.
 */
async function recordNewVolumeImage(identifier, volumeFile, fsUuid) {
  await appsRuntimeState.setVolumeImage(identifier, volumeFile, fsUuid, await hostFilesystemOf(volumeFile));
}

/**
 * What a host filesystem is known by across a reboot: its UUID, or the name of one that
 * has none, as a ZFS dataset is named. A device path is not one: the kernel hands those
 * out anew at each boot, and what is on such a device has a UUID, so one reported
 * without it was not read.
 * @param {{uuid: ?string, source: string}} mount
 * @returns {string|null} Null when it is not known.
 */
function filesystemIdentity({ uuid, source }) {
  if (uuid) return uuid;
  const name = String(source || '').split('[')[0];
  return name && !name.startsWith('/') ? name : null;
}

/**
 * The host filesystem holding a path (filesystemIdentity), or null when it cannot be read.
 * @param {string} target Absolute path.
 * @returns {Promise<string|null>}
 */
async function hostFilesystemOf(target) {
  const res = await serviceHelper.runCommand('findmnt', {
    logError: false, params: ['--json', '--output', 'SOURCE,UUID', '--target', target],
  });
  if (res.error) return null;
  try {
    const [mount] = JSON.parse(res.stdout).filesystems;
    return filesystemIdentity(mount);
  } catch (error) {
    log.warn(`hostFilesystemOf - the filesystem holding ${target} could not be read: ${error.message}`);
    return null;
  }
}

/**
 * Records the host filesystem of an image whose record does not name it. One that cannot
 * be read is left for the next mount check.
 * @param {string} identifier Component identifier or docker app id.
 * @param {string} volumeFile The image, at its recorded path.
 * @returns {Promise<void>}
 */
async function recordHostFilesystem(identifier, volumeFile) {
  const hostFilesystem = await hostFilesystemOf(volumeFile);
  if (!hostFilesystem) return;
  await appsRuntimeState.setVolumeHostFilesystem(identifier, hostFilesystem).catch((error) => {
    log.warn(`recordHostFilesystem - could not record ${hostFilesystem} for ${identifier}: ${error.message}`);
  });
}

/**
 * The filesystem UUID inside a volume image, or null when it cannot be read.
 *
 * Probed with the cache disabled. blkid keys its cache on the path, so a file
 * replaced at a path it has seen before is answered with the UUID of the file
 * that used to be there - which is precisely the substitution this is asked
 * about, answered with the very value that would hide it.
 *
 * @param {string} volumeFile Absolute path of the image.
 * @returns {Promise<string|null>}
 */
async function imageFsUuid(volumeFile) {
  const res = await serviceHelper.runCommand('blkid', {
    runAsRoot: true, params: ['-c', '/dev/null', '-o', 'value', '-s', 'UUID', volumeFile], logError: false,
  });
  if (res.error) return null;
  const uuid = String(res.stdout || '').trim();
  return uuid || null;
}

/**
 * The filesystem type inside a volume image, or null when it holds none that
 * the kernel recognises.
 *
 * Probed with the cache disabled, for the same reason the UUID is.
 *
 * THROWS when the image could not be probed - sudo refusing, a fork that
 * failed, or the file no longer being there. Null is `blkid` saying it finds
 * no filesystem, which is evidence about the image; the rest is evidence
 * about the node, and the two reach the same caller for opposite conclusions.
 *
 * @param {string} volumeFile Absolute path of the image.
 * @returns {Promise<string|null>}
 * @throws When the probe could not be made.
 */
async function imageFsType(volumeFile) {
  const res = await serviceHelper.runCommand('blkid', {
    runAsRoot: true, params: ['-c', '/dev/null', '-o', 'value', '-s', 'TYPE', volumeFile], logError: false,
  });
  const kind = String(res.stdout || '').trim();
  if (kind) return kind;
  // blkid exits 2 for a device it recognises no filesystem on, which is the
  // answer this asks for. Every other failure is this node unable to ask.
  if (res.error && res.error.code !== 2) {
    throw new Error(`imageFsType - could not probe ${volumeFile}: ${res.error.message}`);
  }
  // A file that is not there exits 2 with the same empty output, so "holds no
  // filesystem" and "is not here" arrive identically - and only the first is
  // evidence about the image. The file is asked for separately, because the
  // caller scores the operator for an image that holds no filesystem, and an
  // image removed under this node was never probed at all.
  if (res.error && await fs.access(volumeFile).then(() => false).catch(() => true)) {
    throw new Error(`imageFsType - ${volumeFile} was gone when it was probed`);
  }
  return null;
}

/**
 * The loop device a mount point resolves through, read from the kernel.
 *
 * @param {string} dirPath The mount point.
 * @returns {Promise<string|null>} The device's name (e.g. `loop3`), or null when
 *   nothing is mounted there or the mount is not a loop device.
 */
async function mountedLoopDevice(dirPath) {
  const mountinfo = await fs.readFile('/proc/self/mountinfo', 'utf8').catch(() => null);
  if (mountinfo === null) return null;
  const target = path.resolve(dirPath);
  const unescapeMount = (value) => value.replace(/\\(\d{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
  // The LAST row at the target, not the first: mounts stack, and the one a
  // path resolves through is the one added last. Reading the first learns the
  // image a later mount has already hidden, and records it as the one to come
  // back to - which is stale data, mounted silently on the next boot.
  const at = mountinfo.split('\n').filter((entry) => {
    const fields = entry.split(' ');
    return fields.length > 4 && unescapeMount(fields[4]) === target;
  });
  if (!at.length) return null;
  const line = at[at.length - 1];
  // Everything after the ` - ` separator is fstype, mount source, super options
  const afterSeparator = line.split(' - ')[1];
  const source = afterSeparator ? afterSeparator.split(' ')[1] : null;
  const loop = /^\/dev\/(loop\d+)$/.exec(source || '');
  return loop ? loop[1] : null;
}

/**
 * The image behind a volume that is already mounted, read from the kernel.
 *
 * The authority for a node upgrading with its apps up: the loop device names
 * its own backing file, so the path this node used is readable without
 * searching for it and without trusting a filename.
 *
 * @param {string} dirPath The mount point.
 * @returns {Promise<string|null>} Absolute path of the backing image, or null.
 */
async function mountedImagePath(dirPath) {
  const loop = await mountedLoopDevice(dirPath);
  if (!loop) return null;
  const backing = await fs.readFile(`/sys/block/${loop}/loop/backing_file`, 'utf8').catch(() => null);
  if (!backing) return null;
  // Not unescaped: this is d_path() output from sysfs, which does not mangle
  // anything the way mountinfo escapes space, tab, newline and backslash.
  // Running the mountinfo rule over it would corrupt a path that legitimately
  // contains a backslash-digit sequence, and that path is persisted and later
  // handed to a removal.
  const backingPath = backing.trim();
  // The kernel appends this for a backing file that has been unlinked. The
  // mount is still live and still readable, but the path names nothing and
  // never resolves again, so there is no image here to record a way back to.
  if (backingPath.endsWith(' (deleted)')) {
    log.warn(`mountedImagePath - ${dirPath} is backed by a deleted file (${backingPath}); there is no path to record`);
    return null;
  }
  return backingPath;
}

// Mount points whose loop device the kernel would not switch to direct I/O, so
// the volume reconciler does not ask again on every pass.
const directIoRefused = new Set();

/**
 * Switches the loop device behind a mounted app volume to direct I/O.
 *
 * A loop device in buffered mode caches the image file in the host page cache
 * on top of the cache the filesystem inside it keeps, and both are charged to
 * the app's memory cgroup. The loop worker allocates that second copy without
 * being allowed to do I/O, so a container at its memory limit cannot reclaim
 * it and the kernel kills the app's largest process instead. With direct I/O
 * the image is read and written past the host cache and only the inner copy
 * remains.
 *
 * The kernel refuses when the host filesystem's direct I/O alignment is larger
 * than the loop device's block size (ZFS aligns to its record size), and the
 * volume then stays buffered, as it was mounted.
 *
 * @param {string} mountPoint The volume's mount point.
 * @returns {Promise<boolean>} Whether the loop device now uses direct I/O.
 */
async function useDirectIo(mountPoint) {
  const loop = await mountedLoopDevice(mountPoint);
  if (!loop) return false;
  const current = await fs.readFile(`/sys/block/${loop}/loop/dio`, 'utf8').catch(() => null);
  if (current === null) return false;
  if (current.trim() === '1') return true;
  if (directIoRefused.has(mountPoint)) return false;
  const res = await serviceHelper.runCommand('losetup', {
    runAsRoot: true, params: ['--direct-io=on', `/dev/${loop}`], logError: false,
  });
  if (res.error) {
    directIoRefused.add(mountPoint);
    log.info(`useDirectIo - /dev/${loop} at ${mountPoint} stays buffered: ${res.error.message}`);
    return false;
  }
  log.info(`useDirectIo - /dev/${loop} at ${mountPoint} uses direct I/O`);
  return true;
}

// A volume is shrunk only when what it holds fits in the new size with this share of it left for
// the filesystem's own blocks.
const SHRINK_HEADROOM = 0.1;

/**
 * Whether a component's volume can take the size an update gives it and keep what it holds: a
 * smaller one holds the data now on it, with headroom, and a larger one fits on the disk that
 * holds its image. Asked while the component runs, before anything is taken down.
 * @param {string} appId
 * @param {number} sizeGib the size the update gives it
 * @returns {Promise<{fits: boolean, refusal: (string|null)}>}
 */
async function checkResize(appId, sizeGib) {
  const { path: image } = await getVolumeFilePath(appId);
  if (!image) return { fits: false, refusal: `the volume of ${appId} could not be found` };
  const target = sizeGib * BYTES_PER_GIB;
  const { size } = await fs.stat(image);
  if (target === size) return { fits: true, refusal: null };
  if (target > size) {
    const disk = await fs.statfs(path.dirname(image));
    const free = disk.bavail * disk.bsize;
    if (target - size + config.lockedSystemResources.extrahdd * BYTES_PER_GIB > free) {
      return { fits: false, refusal: `the disk holding the volume of ${appId} has ${(free / BYTES_PER_GIB).toFixed(1)} GB free, too little to grow it to ${sizeGib} GB` };
    }
    return { fits: true, refusal: null };
  }
  const mountPoint = path.join(appsFolder, appId);
  if (!await isPathMounted(mountPoint)) return { fits: false, refusal: `the volume of ${appId} is not mounted, so what it holds cannot be measured` };
  const volume = await fs.statfs(mountPoint);
  const used = (volume.blocks - volume.bfree) * volume.bsize;
  if (used > target * (1 - SHRINK_HEADROOM)) {
    return { fits: false, refusal: `the volume of ${appId} holds ${(used / BYTES_PER_GIB).toFixed(1)} GB, more than fits in ${sizeGib} GB` };
  }
  return { fits: true, refusal: null };
}

/**
 * Whether a size would shrink a component's volume, by the size its image has now.
 * @param {string} appId
 * @param {number} sizeGib
 * @returns {Promise<boolean>} False when there is no volume.
 */
async function wouldShrink(appId, sizeGib) {
  const { path: image } = await getVolumeFilePath(appId);
  if (!image) return false;
  const { size } = await fs.stat(image);
  return sizeGib * BYTES_PER_GIB < size;
}

const SHRINK_IMAGE_SUFFIX = '.shrink';

// What the check of a volume that did not mount found, by docker app id: CLEAN, so the host refuses the
// mount, or DAMAGED. Each attempt that follows tries the mount and not the check, which reads through
// the whole filesystem and says the same until something changes it. A volume put right by hand
// mounts at the next attempt. Forgotten once the volume is mounted, repaired in full, or deleted. A
// check that did not finish found nothing, and is made again.
const lastFound = new Map();

// Why a volume is not mounted, by docker app id, as the last attempt to mount it answered.
const mountFaults = new Map();

/**
 * @param {string} appId Docker app identifier.
 * @returns {string|null} Why the component's volume is not mounted, null when it is or nothing has
 *   tried to mount it.
 */
function mountFault(appId) {
  return mountFaults.get(appId) ?? null;
}

/**
 * Forgets what the last check of a volume found and why it was not mounted, for a volume that is
 * being deleted: the component's next one is another.
 * @param {string} appId Docker app identifier.
 */
function forgetVolume(appId) {
  // eslint-disable-next-line no-use-before-define
  judged.delete(appId);
  lastFound.delete(appId);
  mountFaults.delete(appId);
}

/**
 * What a check of a volume's filesystem says.
 * CLEAN: nothing is wrong with it. REPAIRED: it was damaged, and is whole. DAMAGED: this check
 * does not make it whole. FAILED: e2fsck ran and did not finish, which says nothing of the
 * filesystem. UNANSWERED: it was not run, as something holds the image, or it was stopped.
 */
const FilesystemCheck = Object.freeze({
  CLEAN: 'clean', REPAIRED: 'repaired', DAMAGED: 'damaged', FAILED: 'failed', UNANSWERED: 'unanswered',
});

// What e2fsck is asked to do. PREEN: the repairs it makes unasked. FULL: every repair. Both can end
// in a whole filesystem with files missing (checkAndRepair). READ: nothing but look.
const FsckMode = Object.freeze({ PREEN: '-p', FULL: '-y', READ: '-n' });

// e2fsck's exit status is a set of bits: 1 and 2 say errors were corrected, 4 that errors are
// left. Every bit above those says the run itself did not finish: 8 it failed (short of memory,
// a disk that answers with errors), 32 it was stopped, 128 it could not start.
const E2FSCK_ERRORS_LEFT = 4;
const E2FSCK_HIGHEST_FINISHED = 7;

// The fields read of an ext4 superblock, by their offset in it.
const SUPERBLOCK_BYTES = 1024;
const SUPERBLOCK_MAGIC = 0xEF53;
const SuperblockField = Object.freeze({
  BLOCKS_LOW: 4, LOG_BLOCK_SIZE: 24, MAGIC: 56, INCOMPATIBLE_FEATURES: 96, BLOCKS_HIGH: 336,
});
const FEATURE_64BIT = 0x80;

// Why a volume did not mount, by what becomes of its app (appLifecycle/unusableVolume). Every
// other reason describes the node, or work of FluxOS's own, and may pass.
// Not on this node, or on a disk that is lost or failing: there is nothing here to repair. An
// absent disk is not waited for. systemd starts FluxOS once every disk in fstab is mounted, waits
// for each itself, and starts no FluxOS when one does not come. One absent after that is taken as
// gone.
const VOLUME_LOST_REASONS = new Set([
  'volume_file_missing', 'volume_incomplete_install', 'volume_image_unrecognised', 'host_filesystem_absent', 'host_filesystem_readonly',
]);
// Here, and not made whole by the check FluxOS makes by itself: it left errors, or did not finish. A
// check that does not finish is not waited on. The app is down meanwhile, and what follows for a
// damaged volume loses nothing by it: the app is given up only for a whole copy on another node,
// and a full repair finds nothing to do on a filesystem that is whole.
const VOLUME_DAMAGED_REASONS = new Set(['volume_damaged', 'mount_failed', 'volume_check_failed', 'volume_check_unfinished']);

/**
 * @param {string} reason From ensureAppVolumeMounted, with or without a ': detail' suffix.
 * @returns {boolean} Whether the volume is lost to this node.
 */
function isVolumeLost(reason) {
  return VOLUME_LOST_REASONS.has(String(reason).split(':')[0]);
}

/**
 * @param {string} reason As isVolumeLost takes it.
 * @returns {boolean} Whether the volume is here and damaged.
 */
function isVolumeDamaged(reason) {
  return VOLUME_DAMAGED_REASONS.has(String(reason).split(':')[0]);
}

/**
 * The smaller image a shrink copies a volume into: beside the image, so the rename that puts it
 * in place is one atomic step on one filesystem.
 * @param {string} volumeFile the component's image
 * @returns {string}
 */
function shrinkImagePath(volumeFile) {
  return `${volumeFile}${SHRINK_IMAGE_SUFFIX}`;
}

/**
 * Where the smaller image is mounted while it is filled.
 * @param {string} appId
 * @returns {string}
 */
function shrinkMountPoint(appId) {
  return path.join(volumeShrinkPath, `${appId}${SHRINK_IMAGE_SUFFIX}`);
}

/**
 * Whether a component's volume can be shrunk by copying it into a smaller one: what it holds fits
 * the new size with headroom, and the disk holding its image has room for that a second time
 * (the copy holds only what is written to it).
 * @param {string} appId
 * @param {number} sizeGib
 * @returns {Promise<{image: (string|null), fits: boolean, room: boolean, refusal: (string|null)}>}
 */
async function shrinkPlan(appId, sizeGib) {
  const { path: image } = await getVolumeFilePath(appId);
  if (!image) return { image: null, fits: false, room: false, refusal: `the volume of ${appId} could not be found` };
  const mountPoint = path.join(appsFolder, appId);
  if (!await isPathMounted(mountPoint)) {
    return { image, fits: false, room: false, refusal: `the volume of ${appId} is not mounted, so what it holds cannot be measured` };
  }
  const volume = await fs.statfs(mountPoint);
  const used = (volume.blocks - volume.bfree) * volume.bsize;
  if (used > sizeGib * BYTES_PER_GIB * (1 - SHRINK_HEADROOM)) {
    return {
      image, fits: false, room: false, refusal: `the volume of ${appId} holds ${(used / BYTES_PER_GIB).toFixed(1)} GB, more than fits in ${sizeGib} GB`,
    };
  }
  const disk = await fs.statfs(path.dirname(image));
  const free = disk.bavail * disk.bsize;
  if (used + config.lockedSystemResources.extrahdd * BYTES_PER_GIB > free) {
    return {
      image, fits: true, room: false, refusal: `the disk holding the volume of ${appId} has ${(free / BYTES_PER_GIB).toFixed(1)} GB free, too little for a copy of the ${(used / BYTES_PER_GIB).toFixed(1)} GB it holds`,
    };
  }
  return {
    image, fits: true, room: true, refusal: null,
  };
}

/**
 * Removes what a shrink by copy left: its mount, its image beside the recorded image and every
 * place an image can be, and the mount point. Nothing under the image's own name is touched.
 * @param {string} appId
 * @returns {Promise<void>} Rejects when the mount cannot be taken down.
 */
async function removeShrinkCopy(appId) {
  const mountPoint = shrinkMountPoint(appId);
  if (await isPathMounted(mountPoint)) {
    const error = await asRoot('umount', [mountPoint], { hostMountNamespace: true });
    if (error) throw new Error(`the copy of ${appId}'s volume could not be unmounted: ${error.message}`);
  }
  const dirs = new Set([appVolumesPath, legacyAppVolumesPath]);
  const recorded = await recordedVolumeImage(appId).catch(() => null);
  if (recorded?.path) dirs.add(path.dirname(recorded.path));
  try {
    (await eligibleHostMounts()).forEach((mount) => dirs.add(mount.target));
  } catch (error) {
    log.warn(`removeShrinkCopy - findmnt failed (${error.message}), so only the appvolumes locations and the recorded image's are cleared for ${appId}`);
  }
  const images = [...dirs].map((dir) => shrinkImagePath(path.join(dir, `${appId}FLUXFSVOL`)));
  const removed = await asRoot('rm', ['-f', ...images]);
  if (removed) log.warn(`removeShrinkCopy - the copy of ${appId}'s volume could not be removed: ${removed.message}`);
  await asRoot('rmdir', [mountPoint]);
}

/**
 * Removes every copy a shrink left: run at start, before any shrink can be under way, since a
 * shrink's job is held in memory. Unmounts everything under volumeshrink/, removes its empty
 * mount points, and deletes every `<appId>FLUXFSVOL.shrink` beside the places an image can be.
 * @returns {Promise<number>} the copies removed
 */
async function removeShrinkLeftovers() {
  let removed = 0;
  const shrinkRoot = volumeShrinkPath.replace(/\/+$/, '');
  const mounts = await deviceHelper.listMountedFilesystems().catch(() => []);
  // eslint-disable-next-line no-restricted-syntax
  for (const mount of mounts.filter((row) => String(row.target).startsWith(`${shrinkRoot}/`))) {
    // eslint-disable-next-line no-await-in-loop
    const error = await asRoot('umount', [mount.target], { hostMountNamespace: true });
    if (error) log.error(`removeShrinkLeftovers - ${mount.target} could not be unmounted: ${error.message}`);
  }
  // The mount points, now empty; rmdir removes nothing else.
  const mountPoints = await fs.readdir(volumeShrinkPath).catch(() => []);
  if (mountPoints.length) await asRoot('rmdir', mountPoints.map((entry) => path.join(volumeShrinkPath, entry)));
  const dirs = new Set([appVolumesPath, legacyAppVolumesPath]);
  (await eligibleHostMounts().catch(() => [])).forEach((mount) => dirs.add(mount.target));
  // eslint-disable-next-line no-restricted-syntax
  for (const dir of dirs) {
    // eslint-disable-next-line no-await-in-loop
    const entries = await fs.readdir(dir).catch(() => []);
    const copies = entries.filter((entry) => entry.endsWith(`FLUXFSVOL${SHRINK_IMAGE_SUFFIX}`)).map((entry) => path.join(dir, entry));
    if (copies.length) {
      // eslint-disable-next-line no-await-in-loop
      const error = await asRoot('rm', ['-f', ...copies]);
      if (error) log.error(`removeShrinkLeftovers - ${copies.join(', ')} could not be removed: ${error.message}`);
      else removed += copies.length;
    }
  }
  if (removed) log.info(`removeShrinkLeftovers - removed ${removed} copies a shrink left`);
  return removed;
}

/**
 * Makes the smaller image a volume is copied into, beside its image, and mounts it at
 * shrinkMountPoint. A copy left by an earlier attempt is removed first.
 * @param {string} appId
 * @param {string} image the component's image
 * @param {number} sizeGib
 * @returns {Promise<{image: string, mountPoint: string, fsUuid: string}>} the copy
 */
async function makeShrinkCopy(appId, image, sizeGib) {
  await removeShrinkCopy(appId);
  const copy = shrinkImagePath(image);
  const mountPoint = shrinkMountPoint(appId);
  const fsUuid = crypto.randomUUID();
  try {
    let error = await asRoot('fallocate', ['-l', `${sizeGib}G`, copy]);
    if (!error) error = await asRoot('mke2fs', ['-t', 'ext4', '-q', '-F', '-U', fsUuid, copy]);
    if (!error) error = await asRoot('mkdir', ['-p', mountPoint]);
    if (!error) error = await asRoot('mount', ['-o', APP_VOLUME_MOUNT_OPTIONS, copy, mountPoint], { hostMountNamespace: true });
    if (error) throw new Error(`the copy of ${appId}'s volume could not be made: ${error.message}`);
  } catch (error) {
    await removeShrinkCopy(appId).catch(() => {});
    throw error;
  }
  await useDirectIo(mountPoint);
  return { image: copy, mountPoint, fsUuid };
}

/**
 * The loop devices still backed by an image, as `losetup -j` lists them.
 * @param {string} image
 * @returns {Promise<string[]>} Rejects when losetup cannot be asked.
 */
async function loopDevicesOf(image) {
  const res = await serviceHelper.runCommand('losetup', { runAsRoot: true, params: ['-j', image], logError: false });
  if (res.error) throw new Error(`losetup could not be asked about ${image}: ${res.error.message}`);
  return String(res.stdout || '').split('\n').filter(Boolean);
}

/**
 * The loop devices of an image that something uses: a mount, a container's own mount of it
 * included, or a filesystem tool. One nothing uses, as a FluxOS restart during a repair leaves, is
 * detached. Detaching one in use only has it go with its last user, which a mount asks for already.
 * @param {string} image
 * @returns {Promise<string[]>} As loopDevicesOf.
 */
async function loopDevicesInUse(image) {
  const attached = await loopDevicesOf(image);
  if (!attached.length) return attached;
  await asRoot('losetup', ['-d', ...attached.map((line) => line.split(':')[0])]); // eslint-disable-line no-use-before-define
  return loopDevicesOf(image);
}

/**
 * Puts a filled copy in place of a component's volume, with nothing running on either: unmounts
 * the copy and the volume, records the copy's UUID as the intent, renames the copy over the image,
 * records the image, and mounts it. Before the rename a failure leaves the volume mounted again as
 * it was; after it the image is the copy and is recorded as such.
 * @param {string} appId
 * @param {string} image the component's image
 * @param {{image: string, mountPoint: string, fsUuid: string}} copy from makeShrinkCopy
 * @returns {Promise<void>}
 */
async function swapInShrinkCopy(appId, image, copy) {
  await volumeTurn.hold(appId, 'volume_reshaping', () => swapInShrinkCopyHeld(appId, image, copy));
}

async function swapInShrinkCopyHeld(appId, image, copy) {
  const volumeMount = path.join(appsFolder, appId);
  const remountVolume = async () => {
    if (await isPathMounted(volumeMount)) return;
    const error = await asRoot('mount', ['-o', APP_VOLUME_MOUNT_OPTIONS, image, volumeMount], { hostMountNamespace: true });
    if (error) log.error(`swapInShrinkCopy - the volume of ${appId} could not be mounted again: ${error.message}`);
    else await useDirectIo(volumeMount);
  };

  await asRoot('sync', []);
  let error = await asRoot('umount', [copy.mountPoint], { hostMountNamespace: true });
  if (error) throw new Error(`the copy of ${appId}'s volume could not be unmounted: ${error.message}`);
  error = await asRoot('umount', [volumeMount], { hostMountNamespace: true });
  if (error) throw new Error(`the volume of ${appId} could not be unmounted: ${error.message}`);
  // Something still holding the old filesystem (a container that mounts it and was not taken
  // down) would keep writing to it after the copy replaced it.
  const holders = await loopDevicesInUse(image).catch((failure) => [failure.message]);
  if (holders.length) {
    await remountVolume();
    throw new Error(`the volume of ${appId} is still in use after it was unmounted: ${holders.join('; ')}`);
  }

  try {
    await appsRuntimeState.setShrinkIntent(appId, copy.fsUuid);
  } catch (failure) {
    await remountVolume();
    throw failure;
  }
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SHRINK_BEFORE_RENAME, appId);
  error = await asRoot('mv', ['-f', copy.image, image]);
  if (error) {
    await appsRuntimeState.setShrinkIntent(appId, null).catch(() => {});
    await remountVolume();
    throw new Error(`the copy of ${appId}'s volume could not be put in its place: ${error.message}`);
  }
  await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SHRINK_BEFORE_RECORD, appId);
  await appsRuntimeState.setVolumeImage(appId, image, copy.fsUuid, await hostFilesystemOf(image));
  await asRoot('rmdir', [copy.mountPoint]);
  await remountVolume();
  if (!await isPathMounted(volumeMount)) throw new Error(`the shrunk volume of ${appId} could not be mounted`);
  // eslint-disable-next-line no-use-before-define
  await settleMountedVolume(volumeMount).catch((failure) => log.error(`swapInShrinkCopy - ${failure.message}`));
}

/**
 * Settles a shrink that stopped between recording its intent and recording the new image: the
 * UUID the image file carries says whether the copy was renamed over it. Anything else is left for
 * the mount's own check to refuse.
 * @param {string} appId
 * @returns {Promise<void>}
 */
async function resolveShrinkIntent(appId) {
  const intent = await appsRuntimeState.getShrinkIntent(appId);
  if (!intent) return;
  const recorded = await recordedVolumeImage(appId);
  if (!recorded?.path) return;
  const carried = await imageFsUuid(recorded.path);
  if (carried === intent) {
    await appsRuntimeState.setVolumeImage(appId, recorded.path, intent, await hostFilesystemOf(recorded.path));
    log.info(`resolveShrinkIntent - ${appId}'s shrunk image was in place; recorded`);
  } else if (carried && carried === recorded.fsUuid) {
    await appsRuntimeState.setShrinkIntent(appId, null);
    log.info(`resolveShrinkIntent - ${appId}'s shrink stopped before its copy was put in place`);
  }
}

async function asRoot(command, params, options = {}) {
  const res = await serviceHelper.runCommand(command, { runAsRoot: true, params, logError: false, ...options });
  return res.error;
}

/**
 * Runs a filesystem tool on an image through a loop device of its own.
 *
 * Linux gives a block device to one user at a time: while e2fsck or resize2fs has it, a mount of
 * the image and a second tool are refused, and while the volume is mounted, in any namespace, the
 * tool is. It does not for a file, which a tool and a mount can both write to. volumeTurn keeps
 * FluxOS's own work apart; this holds for everything else, and for a tool that outlives a FluxOS
 * restart.
 *
 * --nooverlap gives the device the image has when it has one, which is what makes every user meet
 * on it. Detached while a tool that will not end still has it, it goes when the tool does.
 * @param {string} image
 * @param {function(string): Promise<*>} run Given the device.
 * @returns {Promise<*>} What `run` returns. Rejects when the image could not be attached.
 */
async function onLoopDevice(image, run) {
  const attached = await serviceHelper.runCommand('losetup', { runAsRoot: true, params: ['--nooverlap', '-f', '--show', image], logError: false });
  const device = String(attached.stdout || '').trim();
  if (attached.error || !device) throw new Error(`${image} could not be attached to a loop device: ${attached.error?.message ?? 'none was given'}`);
  try {
    return await run(device);
  } finally {
    await asRoot('losetup', ['-d', device]);
  }
}

/**
 * Whether a device is mounted, as this process sees the mount table.
 * @param {string} device
 * @returns {Promise<boolean>} False when it cannot be told.
 */
async function isDeviceMounted(device) {
  const mountinfo = await fs.readFile('/proc/self/mountinfo', 'utf8').catch(() => '');
  return mountinfo.split('\n').some((entry) => entry.split(' - ')[1]?.split(' ')[1] === device);
}

/**
 * Runs e2fsck over a volume's image. Every check and repair of a volume goes through here, so
 * that one rule decides what a run says.
 *
 * Only a run that finished says anything of the filesystem. A repair stopped part way leaves one
 * that reads as broken, and that the same repair makes whole when it is let finish. An app whose
 * data is nowhere else is removed when its repair ends in DAMAGED, so a run that did not finish is
 * FAILED.
 *
 * The run has no limit on its time, its output or its silence. All three follow the size of the
 * data: a repair prints a line or more per damaged file, and nothing at all while it copies a
 * large one. A limit would cut off the largest volumes first, and leave them broken. systemd and
 * Kubernetes set none on their checks either.
 *
 * A disk that stops answering is not a reason for one. The kernel times out a request to a
 * physical disk, and e2fsck then fails. It waits without end for a virtual disk, but where FluxOS
 * shares that disk with its apps it waits too, and no limit kept here could act. `signal` is the
 * way out in every case: a removal stops the run, having no use for the filesystem.
 * @param {string} mode One of FsckMode.
 * @param {string} image
 * @param {AbortSignal|null} [signal] Stops the run.
 * @returns {Promise<string>} One of FilesystemCheck.
 */
async function runE2fsck(mode, image, signal = null) {
  if (signal?.aborted) return FilesystemCheck.UNANSWERED;
  let mounted = false;
  let result;
  try {
    result = await onLoopDevice(image, async (device) => {
      // Streamed, as the output is not wanted and can be far larger than a buffer for it.
      const run = await serviceHelper.runStreamingCommand('e2fsck', {
        runAsRoot: true, params: ['-f', mode, device], signal, logError: false,
      });
      // Something outside FluxOS, as an old @reboot job, can mount the volume first.
      if (run.error) mounted = await isDeviceMounted(device);
      return run;
    });
  } catch (error) {
    log.warn(`runE2fsck - ${error.message}`);
    return FilesystemCheck.UNANSWERED;
  }
  const { code, error } = result;
  if (signal?.aborted || mounted) return FilesystemCheck.UNANSWERED;
  if (!Number.isInteger(code) || code > E2FSCK_HIGHEST_FINISHED) {
    log.warn(`runE2fsck - e2fsck ${mode} of ${image} did not finish: ${error?.message}`);
    return FilesystemCheck.FAILED;
  }
  if (code >= E2FSCK_ERRORS_LEFT) return FilesystemCheck.DAMAGED;
  return code === 0 ? FilesystemCheck.CLEAN : FilesystemCheck.REPAIRED;
}

/**
 * Runs an e2fsck that can correct a component's volume, with that on record from before it starts:
 * a repair leaves out the files it could not save, in either mode, and says so nowhere. The record
 * goes only when this run found nothing to correct or was not made, and an earlier one stands.
 * @param {string} appId
 * @param {string} mode PREEN or FULL of FsckMode.
 * @param {string} image
 * @param {AbortSignal|null} [signal] Stops the run.
 * @returns {Promise<string>} One of FilesystemCheck; UNANSWERED, and no run, when it could not be recorded.
 */
async function checkAndRepair(appId, mode, image, signal = null) {
  let before;
  try {
    before = await appsRuntimeState.isFilesystemRepaired(appId);
    if (!before) await appsRuntimeState.setFilesystemRepaired(appId, true);
  } catch (error) {
    log.error(`checkAndRepair - the filesystem of ${appId} is not checked, as a repair of it could not be recorded: ${error.message}`);
    return FilesystemCheck.UNANSWERED;
  }
  const found = await runE2fsck(mode, image, signal);
  const untouched = found === FilesystemCheck.CLEAN || (found === FilesystemCheck.UNANSWERED && !signal?.aborted);
  if (!before && untouched) {
    await appsRuntimeState.setFilesystemRepaired(appId, false).catch((error) => {
      log.warn(`checkAndRepair - the filesystem of ${appId} stays recorded as repaired, which it is not: ${error.message}`);
    });
  }
  return found;
}

/**
 * Where an image can hold its filesystem's superblock: the first, and the copies ext4 keeps at the
 * start of block groups 1 and the powers of 3, 5 and 7. The block size sets how large a group is,
 * and an image that has lost its superblock does not say it, so every one is covered.
 * @param {number} imageBytes
 * @returns {number[]} Offsets in the image.
 */
function superblockOffsets(imageBytes) {
  const offsets = [SUPERBLOCK_BYTES];
  for (let blockSize = 1024; blockSize <= 65536; blockSize *= 2) {
    const groupBytes = blockSize * 8 * blockSize;
    const groups = [1];
    [3, 5, 7].forEach((base) => {
      for (let group = base; group * groupBytes < imageBytes; group *= base) groups.push(group);
    });
    // Block 0 is left free for a boot sector, so with blocks this small every group starts one later.
    groups.forEach((group) => offsets.push(group * groupBytes + (blockSize === 1024 ? blockSize : 0)));
  }
  return offsets.filter((offset) => offset + SUPERBLOCK_BYTES <= imageBytes);
}

/**
 * Whether an image holds nothing a repair can start from: no superblock is left in it, or every
 * one left is of a filesystem larger than the image, whose end is gone. e2fsck fails on both, with
 * the exit status it has for a run short of memory, so the image is asked instead of e2fsck.
 * @param {string} image
 * @returns {Promise<boolean>} Rejects when the image cannot be read, which says nothing of it.
 */
async function isBeyondRepair(image) {
  const file = await fs.open(image, 'r');
  try {
    const { size } = await file.stat();
    // eslint-disable-next-line no-restricted-syntax
    for (const offset of superblockOffsets(size)) {
      // eslint-disable-next-line no-await-in-loop
      const { buffer } = await file.read(Buffer.alloc(SUPERBLOCK_BYTES), 0, SUPERBLOCK_BYTES, offset);
      if (buffer.readUInt16LE(SuperblockField.MAGIC) === SUPERBLOCK_MAGIC) {
        // eslint-disable-next-line no-bitwise
        const high = buffer.readUInt32LE(SuperblockField.INCOMPATIBLE_FEATURES) & FEATURE_64BIT ? buffer.readUInt32LE(SuperblockField.BLOCKS_HIGH) : 0;
        const blocks = high * 2 ** 32 + buffer.readUInt32LE(SuperblockField.BLOCKS_LOW);
        if (blocks * 1024 * 2 ** buffer.readUInt32LE(SuperblockField.LOG_BLOCK_SIZE) <= size) return false;
      }
    }
    return true;
  } finally {
    await file.close();
  }
}

/**
 * Runs resize2fs over the image of an unmounted volume. It has no limit on its time, for the
 * reason runE2fsck has none: a shrink moves every block beyond the new size, and one stopped part
 * way leaves a filesystem that needs a full repair.
 * @param {string} image
 * @param {string[]} size The new size as resize2fs takes it, or nothing for the size of the image.
 * @param {AbortSignal|null} signal Stops the run.
 * @returns {Promise<Error|null>}
 */
async function runResize2fs(image, size, signal) {
  try {
    const { error, stderr } = await onLoopDevice(image, (device) => serviceHelper.runStreamingCommand('resize2fs', {
      runAsRoot: true, params: [device, ...size], signal, logError: false,
    }));
    return error && new Error(`${error.message} ${stderr}`.trim());
  } catch (error) {
    return error;
  }
}

/**
 * @param {string} found One of FilesystemCheck.
 * @returns {boolean} Whether the filesystem is known to be whole.
 */
function isWhole(found) {
  return found === FilesystemCheck.CLEAN || found === FilesystemCheck.REPAIRED;
}

/**
 * @param {AbortSignal|null} signal The caller's.
 * @param {object} turn The turn held on the volume (volumeTurn).
 * @returns {AbortSignal} Aborts when either does.
 */
function stopsWith(signal, turn) {
  return signal ? AbortSignal.any([signal, turn.signal]) : turn.signal;
}

/**
 * Brings a component's volume to the size an update gives it, keeping what it holds. The component
 * is stopped. A volume grows mounted; one that shrinks is unmounted, checked and shrunk, and mounted
 * again whether or not it shrank. An unmount leaves the filesystem in use in every container that has
 * it mounted, so before a volume shrinks its caller takes down each component that mounts it and
 * holds it against file operations (volumeExecutor.reserveVolume).
 * @param {string} appId
 * @param {number} sizeGib
 * @param {AbortSignal|null} [signal] Stops the resize, for a removal of the app. The volume is then
 *   left unmounted, and rejected with the signal's reason.
 * @returns {Promise<('unchanged'|'grown'|'shrunk')>} Rejects when the volume cannot be brought to
 *   the size; it then holds what it held, at its old size.
 */
async function resizeVolume(appId, sizeGib, signal = null) {
  return volumeTurn.hold(appId, 'volume_reshaping', (turn) => resizeVolumeHeld(appId, sizeGib, stopsWith(signal, turn)), { signal });
}

async function resizeVolumeHeld(appId, sizeGib, signal) {
  const { path: image } = await getVolumeFilePath(appId);
  if (!image) throw new Error(`the volume of ${appId} could not be found`);
  const target = sizeGib * BYTES_PER_GIB;
  const { size } = await fs.stat(image);
  const mountPoint = path.join(appsFolder, appId);

  // An image already at the size can hold a filesystem that is not, from a resize cut short.
  if (target >= size) {
    let error = await asRoot('fallocate', ['-l', `${sizeGib}G`, image]);
    if (error) throw new Error(`the volume of ${appId} could not be extended: ${error.message}`);
    const loop = await mountedLoopDevice(mountPoint);
    if (loop) {
      error = await asRoot('losetup', ['-c', `/dev/${loop}`]);
      // The kernel grows a mounted filesystem itself, in a request that nothing stops part way.
      if (!error) error = await asRoot('resize2fs', [`/dev/${loop}`], { hostMountNamespace: true, timeout: 0 });
    } else {
      const found = await checkAndRepair(appId, FsckMode.PREEN, image, signal);
      error = isWhole(found) ? await runResize2fs(image, [], signal) : new Error(`its check says ${found}`);
      signal?.throwIfAborted();
    }
    if (error) throw new Error(`the filesystem of ${appId} could not be grown: ${error.message}`);
    if (target === size) return 'unchanged';
    log.info(`resizeVolume - ${appId} grown to ${sizeGib} GB`);
    return 'grown';
  }

  await appsRuntimeState.setShrinkingInPlace(appId, true);
  await shrinkInPlace(appId, image, mountPoint, sizeGib, signal);
  log.info(`resizeVolume - ${appId} shrunk to ${sizeGib} GB`);
  return 'shrunk';
}

/**
 * Shrinks a volume's filesystem and image with the volume unmounted, recorded as shrinking in
 * place (appsRuntimeState.setShrinkingInPlace). The record is cleared and the volume mounted again
 * once the filesystem is whole: shrunk, untouched, or checked clean after a resize2fs that failed.
 * One that does not check clean keeps the record and stays unmounted, for the check before its
 * next mount, and so does one whose shrink was stopped.
 * @param {string} appId
 * @param {string} image
 * @param {string} mountPoint
 * @param {number} sizeGib
 * @param {AbortSignal} signal Stops the shrink.
 * @returns {Promise<void>}
 */
async function shrinkInPlace(appId, image, mountPoint, sizeGib, signal) {
  const wasMounted = await isPathMounted(mountPoint);
  if (wasMounted) {
    const error = await asRoot('umount', [mountPoint], { hostMountNamespace: true });
    if (error) {
      await appsRuntimeState.setShrinkingInPlace(appId, false);
      throw new Error(`the volume of ${appId} could not be unmounted to shrink it: ${error.message}`);
    }
  }
  let whole = true;
  try {
    await fluxEventBus.checkpoint(fluxEventBus.Checkpoint.SHRINK_IN_PLACE, appId);
    // A filesystem something still holds (a container mounting it) is not shrunk under it.
    const holders = await loopDevicesInUse(image).catch((failure) => [failure.message]);
    if (holders.length) throw new Error(`the volume of ${appId} is still in use after it was unmounted: ${holders.join('; ')}`);
    const found = await checkAndRepair(appId, FsckMode.PREEN, image, signal);
    signal?.throwIfAborted();
    if (!isWhole(found)) throw new Error(`the filesystem of ${appId} does not check clean: ${found}`);
    whole = false;
    let error = await runResize2fs(image, [`${sizeGib}G`], signal);
    signal?.throwIfAborted();
    if (error) throw new Error(`the filesystem of ${appId} does not shrink to ${sizeGib} GB: ${error.message}`);
    whole = true;
    error = await asRoot('truncate', ['-s', `${sizeGib}G`, image]);
    if (error) throw new Error(`the volume of ${appId} could not be truncated to ${sizeGib} GB: ${error.message}`);
  } finally {
    // resize2fs refuses most shrinks before it changes anything; one it stopped part way leaves a
    // filesystem the check does not pass. A check the signal stops passes nothing.
    if (!whole || signal?.aborted) whole = isWhole(await checkAndRepair(appId, FsckMode.PREEN, image, signal));
    if (whole) {
      await appsRuntimeState.setShrinkingInPlace(appId, false).catch((failure) => {
        log.error(`resizeVolume - the end of the shrink of ${appId} could not be recorded, so it is checked before its next mount: ${failure.message}`);
      });
      // One that a check corrected is looked at first, by the mount the reconciler makes.
      if (wasMounted && !(await appsRuntimeState.isFilesystemRepaired(appId).catch(() => true))) {
        const error = await asRoot('mount', ['-o', APP_VOLUME_MOUNT_OPTIONS, image, mountPoint], { hostMountNamespace: true });
        if (error) log.error(`resizeVolume - the volume of ${appId} could not be mounted again: ${error.message}`);
        else await useDirectIo(mountPoint);
      }
    } else {
      log.error(`resizeVolume - the filesystem of ${appId} may be part shrunk; it is checked before it is mounted again`);
    }
  }
}

/**
 * Whether anything uses a volume image: a loop device, as a container's own mount of the volume
 * keeps one after the volume is unmounted here, or a filesystem tool run on the file itself, which
 * no device shows. True when it cannot be told: repairing a filesystem in use destroys it.
 * @param {string} image
 * @returns {Promise<boolean>}
 */
async function isImageInUse(image) {
  const devices = await loopDevicesInUse(image).catch((error) => [error.message]);
  if (devices.length) return true;
  const escaped = image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tools = await serviceHelper.runCommand('pgrep', { params: ['-f', `(resize2fs|e2fsck) .*${escaped}`], logError: false });
  return tools.error?.code !== 1;
}

/**
 * Checks the filesystem of an unmounted volume and makes the repairs e2fsck makes unasked (e2fsck -p).
 * @param {string} appId
 * @param {string} image
 * @param {AbortSignal} signal Stops the check.
 * @returns {Promise<string>} One of FilesystemCheck.
 */
async function checkFilesystem(appId, image, signal) {
  if (await isImageInUse(image)) return FilesystemCheck.UNANSWERED;
  return checkAndRepair(appId, FsckMode.PREEN, image, signal);
}

/**
 * Repairs the filesystem of a volume in full (e2fsck -y), for a volume the check that loses
 * nothing did not make whole. It can end in a whole filesystem that has lost files, up to all of
 * them, and does not say so: only for data there is no other copy of, which a synced folder
 * would otherwise have its peers delete too.
 * @param {string} identifier Component identifier or docker app id.
 * @param {AbortSignal|null} [signal] Stops the repair, for a removal of the app.
 * @returns {Promise<string>} REPAIRED when the filesystem is whole now, DAMAGED when a finished
 *   repair left it broken or the image holds nothing to repair, FAILED when the repair did not
 *   finish, UNANSWERED when it was not made.
 */
async function repairVolume(identifier, signal = null) {
  const appId = dockerService.getAppIdentifier(identifier);
  if (volumeTurn.heldOn(appId)?.busy) return FilesystemCheck.UNANSWERED;
  try {
    return await volumeTurn.hold(appId, 'volume_checking', (turn) => repairVolumeHeld(appId, stopsWith(signal, turn)), { signal });
  } catch (error) {
    if (signal?.aborted) return FilesystemCheck.UNANSWERED;
    throw error;
  }
}

async function repairVolumeHeld(appId, signal) {
  const { path: image } = await getVolumeFilePath(appId);
  if (!image || await isImageInUse(image)) return FilesystemCheck.UNANSWERED;
  log.warn(`repairVolume - repairing the filesystem of ${appId} in full`);
  const failed = async () => {
    const beyondRepair = await isBeyondRepair(image).catch((error) => {
      log.warn(`repairVolume - what is left of the filesystem of ${appId} could not be read: ${error.message}`);
      return false;
    });
    return beyondRepair ? FilesystemCheck.DAMAGED : FilesystemCheck.FAILED;
  };
  lastFound.delete(appId);
  const repair = await checkAndRepair(appId, FsckMode.FULL, image, signal);
  // The filesystem is not checked after a repair that did not finish: it reads as broken then,
  // whether or not it can be repaired.
  if (repair === FilesystemCheck.FAILED) return failed();
  if (repair === FilesystemCheck.UNANSWERED) return repair;
  // Asked again of the filesystem as it is now: what the repair says of its own work also
  // counts what it found and could not correct.
  const left = await runE2fsck(FsckMode.READ, image, signal);
  if (left === FilesystemCheck.CLEAN) {
    fluxEventBus.publish('volume:repaired', { identifier: appId, full: true });
    return FilesystemCheck.REPAIRED;
  }
  // A look corrects nothing, so an answer that says it did is none.
  if (left === FilesystemCheck.FAILED || left === FilesystemCheck.REPAIRED) return failed();
  return left;
}

/**
 * Checks a volume the kernel knows for a filesystem and did not mount.
 * @param {string} appId
 * @param {string} image
 * @param {object} turn The turn held on the volume (volumeTurn).
 * @returns {Promise<string>} One of FilesystemCheck.
 */
async function checkUnmountedVolume(appId, image, turn) {
  if (lastFound.has(appId)) return lastFound.get(appId);
  turn.markBusy('volume_checking');
  const found = await checkFilesystem(appId, image, turn.signal);
  if (found === FilesystemCheck.CLEAN || found === FilesystemCheck.DAMAGED) lastFound.set(appId, found);
  if (found === FilesystemCheck.REPAIRED) {
    log.warn(`ensureAppVolumeMounted - the filesystem of ${appId} was damaged, and is repaired`);
    fluxEventBus.publish('volume:repaired', { identifier: appId, full: false });
  }
  return found;
}

/**
 * Settles a shrink in place that a FluxOS restart cut short (appsRuntimeState.setShrinkingInPlace):
 * the filesystem is checked and repaired before anything mounts it. A resize2fs or e2fsck still
 * running on the image is waited for.
 * @param {string} appId
 * @param {string} image
 * @param {object} turn The turn held on the volume (volumeTurn).
 * @returns {Promise<string|null>} null once the filesystem is whole, otherwise why it is not mounted
 */
async function settleCutShrink(appId, image, turn) {
  if (await isImageInUse(image)) return 'volume_reshaping';
  turn.markBusy('volume_checking');
  const found = await checkAndRepair(appId, FsckMode.PREEN, image, turn.signal);
  if (found === FilesystemCheck.UNANSWERED) return 'volume_reshaping';
  if (!isWhole(found)) {
    log.error(`ensureAppVolumeMounted - the filesystem of ${appId}, left by a shrink cut short, does not check clean: ${found}`);
    return found === FilesystemCheck.DAMAGED ? 'volume_check_failed' : 'volume_check_unfinished';
  }
  await appsRuntimeState.setShrinkingInPlace(appId, false);
  log.info(`ensureAppVolumeMounted - the filesystem of ${appId}, left by a shrink cut short, checked clean`);
  fluxEventBus.publish('volume:checkedAfterShrink', { identifier: appId });
  return null;
}

/**
 * Locates the backing FLUXFSVOL image for an app component deterministically,
 * without consulting the crontab (whose entries can silently vanish - relying
 * on them once orphaned images on removal and left volumes unmounted after
 * reboot). Candidates mirror where createAppVolume places images: the root of
 * each eligible host volume, or the appvolumes directory (proper and legacy
 * glued layout) when the root filesystem hosts them.
 * An unreadable mount table leaves the appvolumes locations searchable and the
 * rest not, so the answer carries whether the search covered everywhere it
 * should have. A null path is only evidence the image is gone when it did:
 * callers decide what an image they could not look for means to them, and none
 * of them may treat it as one that is not there.
 *
 * @param {string} appId Docker app identifier (e.g. fluxcomp_app).
 * @returns {Promise<{path: string|null, conclusive: boolean, blocked: string|null}>}
 *   Absolute path of the image or null, whether every location was searched,
 *   and which fault stopped it if one did.
 */
async function getVolumeFilePath(appId) {
  // Where this node put it, if it wrote that down. A lookup cannot be answered
  // by a file somebody else named, which is the whole weakness of the search
  // below.
  // Read once, and handed back below: a second read of the same record is a
  // second chance to disagree with this one, and the caller decides what to
  // mount from both.
  let recorded = null;
  let blocked = null;
  // Whether this node knows where it put the image. False when the record
  // would not read, and when the recorded path answered something other than
  // "not here" - in both cases an image found elsewhere cannot be told apart
  // from the recorded one, because there is nothing to compare it against.
  let recordSettled = true;
  try {
    recorded = await recordedVolumeImage(appId);
  } catch (error) {
    // The search still runs - a caller removing an app needs the image found
    // whatever the database is doing, and leaving it is how a node loses a
    // disk to a file nothing will account for again. What the search cannot do
    // is settle anything: it trusts a filename, so a planted one outranks the
    // genuine image, and a caller about to MOUNT what it finds is told the
    // record was not read rather than that it does not exist.
    log.warn(`getVolumeFilePath - the image recorded for ${appId} could not be read (${error.message})`);
    blocked = 'record_unreadable';
    recordSettled = false;
  }
  if (recorded) {
    const failure = await fs.access(recorded.path).then(() => null).catch((error) => error);
    if (!failure) {
      return {
        path: recorded.path, conclusive: true, blocked: null, recorded, recordSettled,
      };
    }
    // The recorded path is where this node put the image. If it cannot be read
    // at all, the search below can still find one - but it cannot say the
    // image is GONE, because the one place it is known to have been is the
    // place that would not answer.
    if (failure.code !== 'ENOENT' && failure.code !== 'ENOTDIR') {
      blocked = 'candidate_path_unreadable';
      recordSettled = false;
      log.warn(`getVolumeFilePath - the recorded image ${recorded.path} could not be read (${failure.code || failure.message})`);
    }
  }

  const volumeFileName = `${appId}FLUXFSVOL`;
  // This node's own directories first, then the mounts. A component installed
  // before the record existed has no stamp until its first successful mount,
  // and until then a file planted under this name on any searched mount would
  // outrank the genuine image here - and then be recorded as this node's own.
  // Nothing else can write into these two.
  const candidates = [
    path.join(appVolumesPath, volumeFileName),
    path.join(legacyAppVolumesPath, volumeFileName),
  ];
  // `blocked` above records which fault stopped the search covering
  // everywhere, or null. A caller reports the fault it actually met: naming
  // the mount table for a disk that answered EIO sends a reader to the wrong
  // thing. It travels with a found path too, where it says which question the
  // search left open rather than why it came up short.

  let mounted = null;
  try {
    mounted = await deviceHelper.listMountedFilesystems();
    (await eligibleHostMounts(mounted)).forEach((mount) => {
      candidates.push(path.join(mount.target, volumeFileName));
    });
  } catch (error) {
    blocked = 'mount_table_unreadable';
    log.warn(`getVolumeFilePath - findmnt failed (${error.message}), searching the appvolumes locations only`);
  }


  // The first hit is the answer. Finding it settles where an image IS,
  // whatever the search could not reach - it does not settle whether the one
  // this node recorded is still where it was put, and a caller about to mount
  // what turned up needs that second answer too.
  let found = null;
  // Images under the same name behind the one that answers. Nothing else in
  // the system will ever mention them: the one that mounts is recorded, and
  // every later lookup is answered from the record without searching. Which
  // of them answers is decided by the candidate order alone, so the rest are
  // named here or nowhere.
  const behind = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const candidate of candidates) {
    // eslint-disable-next-line no-await-in-loop
    const failure = await fs.access(candidate).then(() => null).catch((error) => error);
    if (!failure) {
      if (found) behind.push(candidate);
      else found = candidate;
    // ENOENT and ENOTDIR both say an image is not here, and say it definitely:
    // nothing can exist beneath a path component that is not a directory, and
    // a mount can be a file - docker binds /etc/hostname and its siblings off
    // the host disk, so those are search roots wherever FluxOS runs in a
    // container. Everything else - the disk answering EIO, a directory that
    // denies the lookup - has ruled nothing out, and reporting THAT absent is
    // how a failing disk becomes a tampering event against the operator.
    // Only what the search met before the image turned up bears on the
    // answer: a disk that would not read after it has nothing left to rule in
    // or out.
    } else if (!found && failure.code !== 'ENOENT' && failure.code !== 'ENOTDIR') {
      blocked = blocked || 'candidate_path_unreadable';
      log.warn(`getVolumeFilePath - ${candidate} could not be read (${failure.code || failure.message}), so the image is not ruled out`);
    }
  }

  if (behind.length) {
    log.warn(`getVolumeFilePath - ${appId} has an image at ${[found, ...behind].join(' and ')}; ${found} is the one being used, and the others are left where they are`);
  }

  if (found) {
    return {
      path: found, conclusive: true, blocked, recorded, recordSettled,
    };
  }

  // A search cannot rule an image out of a filesystem that is not mounted.
  if (!blocked && recorded?.hostFilesystem && mounted && !mounted.some((mount) => filesystemIdentity(mount) === recorded.hostFilesystem)) {
    blocked = 'host_filesystem_absent';
    log.warn(`getVolumeFilePath - ${appId}'s image was on filesystem ${recorded.hostFilesystem}, which is not mounted, so the image is not ruled out`);
  }

  return {
    path: null, conclusive: !blocked, blocked, recorded, recordSettled,
  };
}

/**
 * Derives the docker app identifiers of an app's components from the
 * FLUXFSVOL images present on disk - the image filename embeds the component
 * identifier (flux<component>_<app>FLUXFSVOL; legacy single-component apps
 * flux<app>FLUXFSVOL). Ground truth for apps whose local spec cannot
 * enumerate components: enterprise specs are stored with compose emptied and
 * decryption needs fluxbenchd, while the images need nothing.
 * This list IS the component set for an app whose specification cannot be
 * read, so a short one is indistinguishable from an app with fewer
 * components. It therefore says whether every place was searched, the same
 * way getVolumeFilePath does, rather than answering short and looking
 * complete. A caller that cannot use a partial answer still gets what was
 * found, which is what keeps one unreadable directory from costing a node
 * every other app's boot.
 *
 * @param {string} appName Application name.
 * @returns {Promise<{appIds: string[], conclusive: boolean}>} Docker app
 *   identifiers whose images exist on disk, and whether every location was
 *   searched.
 */
async function getComponentAppIdsFromVolumeFiles(appName) {
  const appIds = new Set();
  const searchDirs = new Set([appVolumesPath, legacyAppVolumesPath]);
  let conclusive = true;

  try {
    const mounts = await eligibleHostMounts();
    mounts.forEach((mount) => searchDirs.add(mount.target));
  } catch (error) {
    conclusive = false;
    log.warn(`getComponentAppIdsFromVolumeFiles - findmnt failed (${error.message}), so ${appName}'s component list is not complete`);
  }

  const escapedName = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const componentImage = new RegExp(`^flux\\w+_${escapedName}FLUXFSVOL$`);
  const legacyImage = `flux${appName}FLUXFSVOL`;

  // eslint-disable-next-line no-restricted-syntax
  for (const dir of searchDirs) {
    // eslint-disable-next-line no-await-in-loop
    const failure = await fs.readdir(dir).then((entries) => {
      entries.forEach((entry) => {
        if (componentImage.test(entry) || entry === legacyImage) {
          appIds.add(entry.slice(0, -'FLUXFSVOL'.length));
        }
      });
      return null;
    }).catch((error) => error);
    // A directory that is not there, or a path that is not a directory at all,
    // held no images and says so definitely. One that could not be READ may
    // have held any of them, and the same argument applies as to the mount
    // table: a list short by an unknown amount is not a component set.
    if (failure && failure.code !== 'ENOENT' && failure.code !== 'ENOTDIR') {
      conclusive = false;
      log.warn(`getComponentAppIdsFromVolumeFiles - ${dir} could not be read (${failure.code || failure.message}), so ${appName}'s component list is not complete`);
    }
  }

  return { appIds: [...appIds], conclusive };
}

// A volume is built whole beside the name it is used under and moved there
// once finished, so an image under its own name is always a finished one.
// These name the image while it is built and the folder its contents are
// prepared in.
const UNFINISHED_IMAGE_SUFFIX = '.partial';
const STAGED_CONTENTS_SUFFIX = '.contents';

function unfinishedImagePath(volumeFile) {
  return `${volumeFile}${UNFINISHED_IMAGE_SUFFIX}`;
}

function stagedContentsPath(volumeFile) {
  return `${volumeFile}${STAGED_CONTENTS_SUFFIX}`;
}

/**
 * Deletes what an unfinished build of a component's volume left, on every disk
 * a volume can be built on, and any copy a shrink left. Nothing under the
 * image's own name is touched.
 * @param {string} appId Docker app id.
 * @returns {Promise<void>}
 */
async function removeUnfinishedVolume(appId) {
  const dirs = new Set([appVolumesPath, legacyAppVolumesPath]);
  try {
    (await eligibleHostMounts()).forEach((mount) => dirs.add(mount.target));
  } catch (error) {
    log.warn(`removeUnfinishedVolume - findmnt failed (${error.message}), so only the appvolumes locations are cleared for ${appId}`);
  }
  const volumeFiles = [...dirs].map((dir) => path.join(dir, `${appId}FLUXFSVOL`));
  const paths = volumeFiles.flatMap((volumeFile) => [unfinishedImagePath(volumeFile), stagedContentsPath(volumeFile)]);
  const removed = await serviceHelper.runCommand('rm', { runAsRoot: true, params: ['-rf', ...paths], logError: false });
  if (removed.error) log.warn(`removeUnfinishedVolume - ${appId}'s unfinished volume could not be removed: ${removed.error.message}`);
  await removeShrinkCopy(appId).catch((error) => {
    log.warn(`removeUnfinishedVolume - ${appId}'s shrink copy could not be removed: ${error.message}`);
  });
}

/**
 * Whether FluxOS owes the component a new volume, or null when that cannot be read.
 * @param {string} appId Docker app id.
 * @returns {Promise<boolean|null>}
 */
async function volumeOwed(appId) {
  return appsRuntimeState.isVolumeOwed(appId).catch((error) => {
    log.warn(`ensureAppVolumeMounted - whether a volume is owed to ${appId} could not be read (${error.message})`);
    return null;
  });
}

// The volumes whose top folder this process has settled since each was mounted. Mounting one
// takes it off: another image may be at the path.
const topLevelsFixed = new Set();

/**
 * Ensures an app component's data volume is loop-mounted at its app dir - the
 * level-based desired state FluxOS itself owns (a rw mount replays a dirty
 * ext4 journal automatically). Idempotent: a mounted volume is a no-op. Never
 * deletes anything: content found on the bare mountpoint is shadowed by the
 * mount, loudly, so it stays recoverable underneath.
 * While other work has the volume, the answer is that it does (volume_checking, volume_reshaping,
 * volume_removed_by_fluxos). While another caller mounts it, the answer is what comes of that.
 * @param {string} appId Docker app identifier.
 * @param {object} options
 * @param {boolean} options.awaitCheck As ensureAppVolumeMounted takes it.
 * @returns {Promise<{mounted: boolean, alreadyMounted?: boolean, reason?: string}>}
 */
async function mountAppVolume(appId, { awaitCheck }) {
  const held = volumeTurn.heldOn(appId);
  if (held) return held.answer;
  const mounting = volumeTurn.hold(appId, null, async (turn) => {
    const result = await mountVolumeHeld(appId, turn);
    if (result.mounted && !result.alreadyMounted) {
      topLevelsFixed.delete(path.join(appsFolder, appId));
      mountedAnew.note(appId);
    }
    turn.tell(result);
    return result;
  });
  if (awaitCheck) return mounting;
  // Taken in the step above, as nothing held it.
  const turn = volumeTurn.heldOn(appId);
  const first = await Promise.race([mounting, turn.busied]);
  if (turn.busy) reportUnawaitedCheck(appId, mounting);
  return first;
}

let onUnawaitedCheckEnded = () => {};

/**
 * @param {function(string, {mounted: boolean, imageMoved?: boolean, reason?: string}): (void|Promise<void>)} callback
 *   Given the docker app id and what came of the mount, once a check no caller waited for has ended.
 */
function setOnUnawaitedCheckEnded(callback) {
  onUnawaitedCheckEnded = callback;
}

async function reportUnawaitedCheck(appId, mounting) {
  try {
    const result = await mounting;
    log.info(`ensureAppVolumeMounted - the check of ${appId} has ended: ${result.mounted ? 'mounted' : result.reason}`);
    await onUnawaitedCheckEnded(appId, result);
  } catch (error) {
    log.error(`ensureAppVolumeMounted - what the check of ${appId} led to was not carried out: ${error.message}`);
  }
}

let volumeLook = null;
// The volumes this process has judged since each was mounted, or found mounted.
const judged = new Set();

/**
 * @param {object} look What a volume is judged by before syncthing can see it (appMonitoring/volumeLook).
 * @param {function(string): Promise<boolean>} look.needed Whether a component's volume is looked at.
 * @param {function(string, string): Promise<{wait?: boolean, whilePaused?: boolean}>} look.judge Given
 *   the docker app id and where the volume is mounted for the look: whether it may be mounted in place.
 * @param {function(string, string): Promise<{wait?: boolean}>} look.judgeMounted judge, for a volume
 *   this process finds mounted.
 * @param {function(string, function(): Promise<object>, object): Promise<object|null>} look.mountWhilePaused
 *   Runs a mount with the folder held paused, given what judge answered; null when the folder is
 *   not paused.
 */
function setVolumeLook(look) {
  volumeLook = look;
}

/**
 * Unmounts a volume from where it was looked at. Two mounts of one image are never left to meet: a
 * volume whose look has not ended is not mounted in place.
 * @param {string} lookPoint
 * @returns {Promise<string|null>} Why the look could not be ended, null once it is.
 */
async function endLook(lookPoint) {
  if (!await isPathMounted(lookPoint)) return null;
  const error = await asRoot('umount', [lookPoint], { hostMountNamespace: true });
  if (!error) return null;
  log.error(`ensureAppVolumeMounted - ${lookPoint} could not be unmounted: ${error.message}`);
  return `volume_look_not_ended: ${error.message}`;
}

/**
 * Readies the place a volume is looked at. A look a FluxOS restart cut short is ended first.
 * @param {string} lookPoint
 * @returns {Promise<string|null>} Why the volume cannot be looked at, null when it can.
 */
async function readyLook(lookPoint) {
  const notEnded = await endLook(lookPoint);
  if (notEnded) return notEnded;
  const error = await asRoot('mkdir', ['-p', lookPoint]);
  return error ? `mount_point_unavailable: ${error.message}` : null;
}

/**
 * @param {string} appId Docker app identifier.
 * @returns {function(Error): {wait: boolean}} What a judge that fails has said: nothing, so it is asked again.
 */
function notJudged(appId) {
  return (error) => {
    log.error(`ensureAppVolumeMounted - whether the volume of ${appId} holds its data could not be established: ${error.message}`);
    return { wait: true };
  };
}

/**
 * Judges a volume mounted for a look, ends the look, and mounts it in place when it may be.
 * @param {string} appId Docker app identifier.
 * @param {string} lookPoint Where it is mounted.
 * @param {function(): Promise<{error: Error|null}>} mountInPlace
 * @returns {Promise<{reason?: string, mountRes?: {error: Error|null}}>} The mount in place, or why
 *   there was none.
 */
async function mountOnceLookedAt(appId, lookPoint, mountInPlace) {
  const verdict = await volumeLook.judge(appId, lookPoint).catch(notJudged(appId));
  const notEnded = await endLook(lookPoint);
  if (notEnded) return { reason: notEnded };
  if (verdict.wait) return { reason: 'volume_data_not_established' };
  const mountRes = verdict.whilePaused ? await volumeLook.mountWhilePaused(appId, mountInPlace, verdict) : await mountInPlace();
  return mountRes ? { mountRes } : { reason: 'volume_data_not_established' };
}

async function mountVolumeHeld(appId, turn) {
  const mountPoint = path.join(appsFolder, appId);

  await resolveShrinkIntent(appId).catch((error) => {
    log.warn(`ensureAppVolumeMounted - a shrink of ${appId} could not be settled (${error.message})`);
  });

  if (await isPathMounted(mountPoint)) {
    lastFound.delete(appId);
    // The stamp is checked when THIS node mounts the volume, below. One already
    // mounted is trusted as it is: a mismatch found here could not be acted on -
    // unmounting a running app's volume destroys its live data - and re-reading
    // every mounted image's stamp on every pass would blkid every volume on the
    // node continuously for a check it could not enforce. A mount swapped by
    // something with host root is what this leaves uncovered, and that is
    // outside what the stamp defends.
    //
    // A node that upgrades with its apps running never has to search for their
    // images: the loop device names its own backing file, so the path this
    // node used is readable from the kernel. Taken once, when there is nothing
    // recorded yet.
    // A record with a path but no stamp is not a finished record: the check
    // before a mount is skipped for want of something to compare against, so
    // the component quietly keeps the behaviour this exists to replace. One
    // unreadable probe at learn time must not settle that for good, so the
    // stamp is taken again whenever it is missing.
    // A record that cannot be read is not a record that is absent: writing one
    // here would describe the mount by a path nothing confirmed. The volume is
    // already up, so the bookkeeping waits for a pass that can read it.
    const known = await recordedVolumeImage(appId).catch((error) => {
      log.warn(`ensureAppVolumeMounted - the image recorded for ${appId} could not be read (${error.message}), so nothing is recorded for it now`);
      return undefined;
    });
    if (known !== undefined && (!known || !known.fsUuid)) {
      // What the mount actually resolves through, whenever the kernel will say:
      // a recorded path is where an image was put, and a volume re-created
      // elsewhere leaves that path naming a file this mount does not use.
      // Stamping that file would harden the record onto data the app is not
      // running on.
      // Only what the mount actually resolves through. The kernel not saying
      // is not permission to stamp the recorded path: a volume mounted from
      // somewhere else would then get a complete, self-consistent record for a
      // file the app is not running on, and every later boot would mount that
      // one and pass the check.
      const backing = await mountedImagePath(mountPoint);
      if (backing) {
        const stamp = await imageFsUuid(backing);
        if (!known || stamp) await recordVolumeImage(appId, backing, stamp);
      }
    } else if (known && !known.hostFilesystem && await mountedImagePath(mountPoint) === known.path) {
      await recordHostFilesystem(appId, known.path);
    }
    await useDirectIo(mountPoint);
    if (!judged.has(appId) && await volumeLook?.needed(appId)) {
      const verdict = await volumeLook.judgeMounted(appId, mountPoint).catch(notJudged(appId));
      if (verdict.wait) return { mounted: false, reason: 'volume_data_not_established' };
    }
    judged.add(appId);
    return { mounted: true, alreadyMounted: true };
  }

  const discovered = await getVolumeFilePath(appId);
  if (!discovered.path) {
    if (!discovered.conclusive) return { mounted: false, reason: discovered.blocked };
    // FluxOS owes the component a new volume, or deleted it in a teardown a
    // restart cut short: either way the absence is its own.
    const owed = await volumeOwed(appId);
    if (owed === null) return { mounted: false, reason: 'record_unreadable' };
    if (owed) return { mounted: false, reason: 'volume_owed' };
    if (discovered.recorded?.removedByFluxOs) return { mounted: false, reason: 'volume_removed_by_fluxos' };
    return { mounted: false, reason: 'volume_file_missing' };
  }
  const volumeFile = discovered.path;
  // An image somewhere other than where the record puts it, and no way to tell
  // whether the recorded one is still there: the record would not read, or the
  // path it names answered something other than "not here". Mounting this one
  // skips the stamp for want of anything to compare against, and then writes
  // it down as this node's own - which is the filename search the record
  // exists to replace, run once and made permanent. The volume defers under
  // the fault that stopped the question being settled.
  if (!discovered.recordSettled && (!discovered.recorded || discovered.recorded.path !== volumeFile)) {
    log.warn(`ensureAppVolumeMounted - ${volumeFile} was found for ${appId} while ${discovered.blocked}, so it is not adopted`);
    return { mounted: false, reason: discovered.blocked };
  }

  let shrinkCut;
  try {
    shrinkCut = await appsRuntimeState.getShrinkingInPlace(appId);
  } catch (error) {
    log.warn(`ensureAppVolumeMounted - whether a shrink of ${appId} was cut short could not be read (${error.message})`);
    return { mounted: false, reason: 'record_unreadable' };
  }
  if (shrinkCut) {
    const unsettled = await settleCutShrink(appId, volumeFile, turn);
    if (unsettled) return { mounted: false, reason: unsettled };
  }

  // A disk the kernel remounted read-only after an I/O error still holds the
  // image and still reads, and mount would loop-mount it read-only rather
  // than fail - APP_VOLUME_MOUNT_OPTIONS asks for no explicit `rw`, and
  // util-linux falls back when the backing file cannot be opened for writing.
  // An app whose volume cannot be written to is down regardless, so the
  // volume is refused here by choice, under the reason that names the disk:
  // calling the image missing blames an operator for a hardware fault.
  let readOnlyHost;
  try {
    readOnlyHost = await isOnReadOnlyFilesystem(volumeFile);
  } catch (error) {
    log.warn(`ensureAppVolumeMounted - the mount table could not be read (${error.message}), so ${volumeFile} is not mounted`);
    return { mounted: false, reason: 'mount_table_unreadable' };
  }
  if (readOnlyHost) {
    return { mounted: false, reason: 'host_filesystem_readonly' };
  }

  let mountPointEntries;
  try {
    mountPointEntries = await fs.readdir(mountPoint);
  } catch (error) {
    const mkdir = await serviceHelper.runCommand('mkdir', { runAsRoot: true, params: ['-p', mountPoint] });
    if (mkdir.error) {
      // mkdir -p fails both when the parent denies it and when the path is
      // already there as something other than a directory, and only the
      // second says an app's directory has been replaced. Asked of the path
      // rather than read out of the error, so the two do not share a string.
      const stats = await fs.lstat(mountPoint).catch(() => null);
      if (stats && !stats.isDirectory()) {
        return { mounted: false, reason: 'mount_point_not_a_directory' };
      }
      return { mounted: false, reason: `mount_point_unavailable: ${mkdir.error.message}` };
    }
    mountPointEntries = [];
  }

  if (mountPointEntries.length === 0) {
    // An empty bare mountpoint is locked immutable before mounting so writes
    // through it while the volume is unmounted fail with EPERM instead of
    // silently landing on the host filesystem (bypassing the app's quota and
    // getting orphaned under the next mount). The mounted volume shadows the
    // flag. Both fleet filesystems (ext4, XFS) support it, so a failure is an
    // anomaly - but the flag is defense-in-depth on top of the mount itself,
    // so it must never block bringing the app's volume up.
    const chattr = await serviceHelper.runCommand('chattr', { runAsRoot: true, params: ['+i', mountPoint], logError: false });
    if (chattr.error) {
      log.error(`ensureAppVolumeMounted - could not set ${mountPoint} immutable (unexpected on ext4/XFS): ${chattr.error.message}`);
    }
  } else {
    log.warn(`ensureAppVolumeMounted - ${mountPoint} is not mounted but holds ${mountPointEntries.length} entries; they were written while unmounted and will be shadowed by the volume`);
  }

  // The stamp is a claim about the image AT the recorded path: that the file
  // still sitting where this node put one is the one it put there. A file
  // substituted at that path is refused.
  //
  // It says nothing about an image found somewhere else. A volume legitimately
  // re-created elsewhere, or a record left behind by a release that has since
  // been rolled back, leaves a path this node no longer uses - and refusing on
  // that basis would refuse the app's real data for good, with no way back
  // short of destroying it. So a record that does not describe where the image
  // actually is, is stale rather than damning: it is replaced below.
  //
  // Path-anchored, and that is the boundary: an image deleted at the recorded
  // path and replaced at another searched location is adopted and recorded as
  // moved (volume_image_moved, weight 0), not refused as unrecognised (weight
  // 1) - the two cannot be told apart here. Reaching a searched path other than
  // the app's own mounted volume takes host-level write access, which can
  // manipulate mounts directly; the stamp defends against a container-level app
  // planting a file where the search looks, not against host root.
  // A record FluxOS marked deleted claims no stamp: an image at its path now is
  // one the delete did not take or one FluxOS was making in its place.
  const stamped = discovered.recorded?.removedByFluxOs ? null : discovered.recorded;
  const atRecordedPath = Boolean(stamped) && stamped.path === volumeFile;
  if (atRecordedPath && stamped.fsUuid) {
    const found = await imageFsUuid(volumeFile);
    // A UUID that cannot be read says nothing either way, and the mount itself
    // refuses anything that is not a filesystem. Only a positive mismatch is a
    // refusal here.
    if (found && found !== stamped.fsUuid) {
      log.error(`ensureAppVolumeMounted - ${volumeFile} carries ${found}, not the ${stamped.fsUuid} this node created for ${appId}`);
      return { mounted: false, reason: 'volume_image_unrecognised' };
    }
  }

  // Syncthing acts on a volume within seconds of its mount: it takes what the other holders wrote,
  // and a folder that sends has them delete what is missing. So a replicated volume is first mounted
  // where syncthing has no folder, with the options of the mount in place: one that left the
  // filesystem's journal alone would not show what the app wrote last.
  const lookPoint = await volumeLook?.needed(appId) ? path.join(volumeLookPath, appId) : null;
  if (lookPoint) {
    const notReady = await readyLook(lookPoint);
    if (notReady) return { mounted: false, reason: notReady };
  }
  const mountImage = (target) => serviceHelper.runCommand('mount', {
    runAsRoot: true, hostMountNamespace: true, params: ['-o', APP_VOLUME_MOUNT_OPTIONS, volumeFile, target], logError: false,
  });
  let mountRes = await mountImage(lookPoint ?? mountPoint);
  let kind = null;
  let found = null;
  const loopMachinery = !mountRes.error || await fs.access('/dev/loop-control').then(() => true).catch(() => false);
  if (mountRes.error && loopMachinery && !await isPathMounted(mountPoint)) {
    kind = await imageFsType(volumeFile).catch((error) => {
      log.warn(`ensureAppVolumeMounted - ${volumeFile} could not be probed (${error.message}), so the mount failure is not laid at the image`);
      return 'unprobed';
    });
    // The kernel knows the filesystem and does not mount it: damaged, as a power cut
    // leaves one, or refused for a reason of the host's. The check tells which.
    if (kind === 'ext4') {
      found = await checkUnmountedVolume(appId, volumeFile, turn);
      if (found === FilesystemCheck.REPAIRED) mountRes = await mountImage(lookPoint ?? mountPoint);
    }
  }
  if (mountRes.error) {
    // another actor (e.g. a legacy @reboot job on its last boot) may have
    // mounted in between - that is success, not an error
    if (await isPathMounted(mountPoint)) {
      return { mounted: true, alreadyMounted: true };
    }
    log.error(`ensureAppVolumeMounted - failed to mount ${volumeFile} at ${mountPoint}: ${mountRes.error.message}`);
    // A failed mount is evidence about the image only once the host is known
    // to be able to loop-mount anything at all, and /dev/loop-control is that
    // condition itself - present exactly when the kernel offers the machinery.
    // Read directly rather than inferred from a command's exit status, which
    // cannot tell "no free device" from "not permitted to ask": a host fault
    // suppresses the only record an overwritten image ever gets, so the
    // narrow, positively-established case is the only one that may claim it.
    if (!loopMachinery) {
      return { mounted: false, reason: 'loop_unavailable' };
    }
    // The machinery being offered is not the same as a device being free, and
    // a mount can fail for the host's reasons long after that - every loop
    // device taken, sudo refusing, the fork failing under memory pressure. So
    // the image is asked directly: a filesystem the kernel recognises means
    // the mount failed for a reason that is not the image, and only an image
    // that no longer holds one is evidence about the volume itself.
    // A filesystem the kernel recognises, or a probe that could not be made at
    // all: neither is evidence that the image is what went wrong, and only the
    // image is scored against the operator. The probe runs through the same
    // sudo and the same fork the mount just failed on, so the case where it
    // cannot answer is the case this is asked in.
    if (found === FilesystemCheck.DAMAGED) return { mounted: false, reason: 'volume_damaged' };
    if (found === FilesystemCheck.FAILED) return { mounted: false, reason: 'volume_check_unfinished' };
    if (kind) {
      return { mounted: false, reason: `mount_host_refused: ${mountRes.error.message}` };
    }
    // The image holds no filesystem. A volume FluxOS owes the component is one
    // whose creation stopped between allocating the file and formatting it, and
    // the reconciler makes it again. If this node recorded stamping one at this
    // path it has been overwritten, which is evidence about the volume. If it
    // never recorded one, the install died between allocating the file and
    // formatting it - the node's own unfinished work, not the operator's, so it
    // is not laid at the image. (A record that would not read returned above, so
    // no record here means there is none, not that it could not be asked for.)
    const owed = await volumeOwed(appId);
    if (owed === null) return { mounted: false, reason: 'record_unreadable' };
    if (owed) return { mounted: false, reason: 'volume_owed' };
    if (stamped) {
      return { mounted: false, reason: `mount_failed: ${mountRes.error.message}` };
    }
    return { mounted: false, reason: `volume_incomplete_install: ${mountRes.error.message}` };
  }

  if (lookPoint) {
    const looked = await mountOnceLookedAt(appId, lookPoint, () => mountImage(mountPoint));
    if (looked.reason) return { mounted: false, reason: looked.reason };
    if (looked.mountRes.error) {
      if (await isPathMounted(mountPoint)) return { mounted: true, alreadyMounted: true };
      log.error(`ensureAppVolumeMounted - failed to mount ${volumeFile} at ${mountPoint}: ${looked.mountRes.error.message}`);
      return { mounted: false, reason: `mount_host_refused: ${looked.mountRes.error.message}` };
    }
  }

  log.info(`ensureAppVolumeMounted - mounted ${volumeFile} at ${mountPoint}`);
  judged.add(appId);
  lastFound.delete(appId);
  await useDirectIo(mountPoint);
  // An image found by the search is recorded now that it is known to mount, so
  // the search runs once for it and the lookup answers ever after.
  // Recorded now that the mount has proved the image real: a first discovery,
  // a stamp that could not be read last time, or a record naming a path this
  // node no longer uses. Leaving that last one would send every later boot
  // back through the filename search this record exists to remove, and hand
  // the refusal above to whatever turned up at the old path.
  if (!atRecordedPath || !stamped.fsUuid) {
    const stamp = await imageFsUuid(volumeFile);
    if (!atRecordedPath || stamp) await recordVolumeImage(appId, volumeFile, stamp);
  } else if (!stamped.hostFilesystem) {
    await recordHostFilesystem(appId, volumeFile);
  }
  // An image this node recorded a place for, found somewhere else. The stamp
  // is only a claim about the recorded path, so the one that just mounted was
  // never compared against it - a volume re-created elsewhere and an image
  // deleted and replaced elsewhere arrive here identically. Refusing would
  // refuse the first for good, so the record is replaced and the fact reported
  // rather than swallowed: deleting the image alone is recorded, and deleting
  // it and leaving another would otherwise be the quieter of the two.
  const imageMoved = Boolean(stamped) && stamped.path !== volumeFile;
  return { mounted: true, alreadyMounted: false, imageMoved };
}

/**
 * Puts the top folder of a volume just mounted at an app's path as it is kept
 * between starts (volumeTopLevel). Every mount of a filesystem new to the path
 * ends with this: the flag is the filesystem's, and a new one has it off. One that
 * could not be settled is settled again, or refused, by the next
 * ensureAppVolumeMounted.
 * @param {string} mountPoint Where the volume is mounted.
 * @returns {Promise<void>}
 * @throws {Error} When the top folder could not be put so.
 */
async function settleMountedVolume(mountPoint) {
  topLevelsFixed.delete(mountPoint);
  await volumeTopLevel.settleTopLevel(mountPoint);
  topLevelsFixed.add(mountPoint);
}

async function mountWithTopFolder(appId, options) {
  const result = await mountAppVolume(appId, options);
  if (!result.mounted) return result;
  const mountPoint = path.join(appsFolder, appId);
  if (result.alreadyMounted && topLevelsFixed.has(mountPoint)) return result;
  try {
    await settleMountedVolume(mountPoint);
  } catch (error) {
    log.error(`ensureAppVolumeMounted - ${error.message}`);
    return { mounted: false, reason: `top_folder_not_fixed: ${error.message}` };
  }
  return result;
}

/**
 * mountAppVolume, and the mounted volume's top folder as it is kept between
 * starts (volumeTopLevel): a volume whose top folder cannot be fixed is not one a
 * container may be given. Why it is not mounted is kept for mountFault.
 * @param {string} identifier Component identifier (comp_app), app name, or docker app id.
 * @param {object} [options]
 * @param {boolean} [options.awaitCheck] False for a caller with other volumes or apps to see to: a
 *   mount that has to check the filesystem first answers volume_checking as the check starts. The
 *   check goes on, and what comes of it is given to setOnUnawaitedCheckEnded's callback.
 * @returns {Promise<{mounted: boolean, alreadyMounted?: boolean, reason?: string}>}
 */
async function ensureAppVolumeMounted(identifier, { awaitCheck = true } = {}) {
  const appId = dockerService.getAppIdentifier(identifier);
  const result = await mountWithTopFolder(appId, { awaitCheck });
  if (result.mounted) mountFaults.delete(appId);
  else mountFaults.set(appId, result.reason);
  return result;
}

async function verifyAppVolumeMount(appName, isComponent, componentName) {
  const identifier = isComponent ? `${componentName}_${appName}` : appName;
  const appId = dockerService.getAppIdentifier(identifier);
  const mountPath = `${appsFolder}${appId}`;

  const result = await serviceHelper.runCommand('findmnt', { params: ['--target', mountPath, '--json'] });
  if (result.error) {
    const errorMessage = `Volume mount verification failed for ${mountPath}. Mount does not exist or is not accessible.`;
    log.error(`${errorMessage} Details: ${result.error.message}`);
    throw new Error(errorMessage);
  }

  try {
    const parsed = JSON.parse(result.stdout);
    const mount = parsed.filesystems?.[0];
    if (mount && mount.target === mountPath) {
      log.info(`Volume mount verified for ${identifier} at ${mountPath}`);
      return true;
    }
  } catch (parseError) {
    log.error(`Volume mount verification: failed to parse findmnt output for ${mountPath}`);
  }

  throw new Error(`Volume mount verification failed for ${mountPath}. Mount does not exist or is not accessible.`);
}

/**
 * Creates a folder a mount names at the top of a volume, as root, mode 777, the
 * same mode volume creation gives the paths it makes: the container's user is not
 * root, and a path added to an existing volume must be as writable to it as one
 * the volume was created with. The mode is given to the call that creates the
 * path, so nothing is changed that this call did not make. Uses runCommand
 * (execFile, no shell) so paths are passed as arguments and cannot be
 * shell-interpreted. Throws if the command fails.
 * @param {string} fullPath Absolute host path to create, in a top folder that is open.
 */
async function createMountFolder(fullPath) {
  const create = await serviceHelper.runCommand('mkdir', { runAsRoot: true, params: ['-m', '777', fullPath] });
  if (create.error) throw create.error;
  log.info(`Created directory mount with 777 permissions: ${fullPath}`);
}

/**
 * Makes sure a mount source in a mounted volume exists and is what it appears to
 * be: a link there is refused, not followed. A missing folder is created at the
 * volume's top with the top folder opened for it. A file mount is settled
 * (fileMounts): its file in the file-mounts folder and its name at the top are
 * one plain file, created empty when neither is there.
 * @param {string} mountPoint Where the volume is mounted.
 * @param {string} name The mount's name: a folder at the volume's top, or a file mount's file name.
 * @param {boolean} isFile True for a file mount, false for a directory.
 * @param {object} [options]
 * @param {boolean} [options.catchingUp] The volume is receiving its data: a file mount's folder is made, and not the file.
 * @returns {Promise<void>}
 * @throws {Error} When the source is not a plain directory or file.
 */
async function ensureMountSource(mountPoint, name, isFile, { catchingUp = false } = {}) {
  if (isFile && !catchingUp) {
    await volumeTopLevel.withTopLevel(mountPoint, (openTop) => fileMounts.settle(mountPoint, [name], openTop));
    await requirePlainMountSources([path.join(mountPoint, fileMounts.folderRelative(name)), path.join(mountPoint, name)]);
    return;
  }
  const fullPath = path.join(mountPoint, isFile ? FILE_MOUNTS_FOLDER : name);
  const present = await fs.lstat(fullPath).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (!present) {
    log.warn(`Path missing, creating: ${fullPath}`);
    await volumeTopLevel.withTopLevelOpen(mountPoint, () => createMountFolder(fullPath));
  }
  // What is there is looked at as itself: a container start looks again with the top folder fixed.
  await requirePlainMountSources([fullPath]);
}

/**
 * Keeps the top folder of a component's mounted volume between starts as the app's
 * specification has it (volumeTopLevel.restAsSpecified). Its file mounts are its own
 * and the files other components mount from it.
 * @param {object} appSpecifications The app's specification.
 * @param {object} component The component's specification (the app's own, for an app without components).
 * @param {string} identifier Component identifier (comp_app) or app name.
 * @returns {Promise<void>}
 * @throws {Error} When the top folder could not be put so, or the specification cannot be read.
 */
async function restTopLevelAsSpecified(appSpecifications, component, identifier) {
  const mounts = mountParser.volumeMountsOf(appSpecifications, component);
  if (!mounts) throw new Error(`The specification of ${identifier}'s app cannot be read`);
  await volumeTopLevel.restAsSpecified(path.join(appsFolder, dockerService.getAppIdentifier(identifier)), mounts.files.length > 0);
}

/**
 * Settles the file mounts of a component whose volume is mounted (fileMounts),
 * whether or not its container runs: a volume an earlier release made gets its
 * file-mounts folder, and two copies that have come apart become one file. Its
 * file mounts are its own and the files other components mount from it.
 * @param {object} appSpecifications The app's specification.
 * @param {object} component The component's specification (the app's own, for an app without components).
 * @param {string} identifier Component identifier (comp_app) or app name.
 * @returns {Promise<void>}
 * @throws {Error} When a file mount is not a plain file, or the specification cannot be read.
 */
async function settleFileMounts(appSpecifications, component, identifier) {
  const mounts = mountParser.volumeMountsOf(appSpecifications, component);
  if (!mounts) throw new Error(`The specification of ${identifier}'s app cannot be read`);
  const names = mounts.files;
  if (!names.length) return;
  const mountPoint = path.join(appsFolder, dockerService.getAppIdentifier(identifier));
  await volumeTopLevel.withTopLevel(mountPoint, (openTop) => fileMounts.settle(mountPoint, names, openTop));
}

/**
 * Moves what nothing names at the top of a component's mounted volume into its
 * backup folder (unclaimedEntries).
 * @param {object} appSpecifications The app's specification.
 * @param {object} component The component's specification (the app's own, for an app without components).
 * @param {string} identifier Component identifier (comp_app) or app name.
 * @returns {Promise<string[]>} The entries moved.
 */
async function moveUnclaimedEntries(appSpecifications, component, identifier) {
  // eslint-disable-next-line global-require
  const unclaimedEntries = require('../appSystem/unclaimedEntries');
  return unclaimedEntries.moveUnclaimed(appSpecifications, component, identifier, path.join(appsFolder, dockerService.getAppIdentifier(identifier)));
}

/**
 * Records an image that mounted from somewhere other than where this node
 * recorded it.
 *
 * The mount replaces the record, so the pass that mounted is the only one
 * able to report the move - every later pass has the new location in the
 * record and nothing left to compare it against.
 *
 * @param {string} appName Main app name, which the event is recorded against.
 * @param {string} identifier Component identifier whose volume was mounted.
 * @param {object} mountResult What ensureAppVolumeMounted answered.
 * @returns {Promise<void>}
 */
async function recordImageMovedIfFound(appName, identifier, mountResult) {
  if (!mountResult.imageMoved) return;
  await appTamperingDetectionService.recordEvent(
    appName,
    'volume_image_moved',
    `Volume image for ${identifier} was found somewhere other than where this node recorded it`,
  );
}

/**
 * Ensures every host bind-mount path a component declares in its containerData
 * exists before its container is created or (re)started. Syncthing cleanup can
 * delete a mount source while a container is stopped, which would make the next
 * Docker start fail; recreating the directory/file here prevents that. Idempotent
 * and safe to call on every start — existing paths are left untouched.
 * @param {object} appSpecifications Component (or v<=3 app) specifications.
 * @param {string} appName Main app name.
 * @param {boolean} isComponent True if a Docker Compose component.
 * @param {object} fullAppSpecs Full app specifications (needed for component-reference mounts).
 * @param {object} [options]
 * @param {boolean} [options.starting] The container starts next, so every source has to
 *   exist. Otherwise it is only created, and a file mount of a volume that is still
 *   catching up is left for the start.
 * @returns {Promise<void>}
 */
async function ensureMountPathsExist(appSpecifications, appName, isComponent, fullAppSpecs, { starting = false } = {}) {
  const identifier = isComponent ? `${appSpecifications.name}_${appName}` : appName;
  const appId = dockerService.getAppIdentifier(identifier);

  // Structure created on the bare app dir would land on the host filesystem
  // instead of the app's volume, so the volume must be mounted first - and it
  // is level-based desired state, so mount it rather than merely assert.
  const volumeMount = await ensureAppVolumeMounted(identifier);
  if (!volumeMount.mounted) {
    throw new Error(`Data volume for ${appId} is not mounted (${volumeMount.reason}); refusing to create mount paths on the bare directory`);
  }
  await recordImageMovedIfFound(appName, identifier, volumeMount);

  let parsedMounts;
  try {
    parsedMounts = mountParser.parseContainerData(appSpecifications.containerData);
  } catch (error) {
    log.error(`Failed to parse containerData for ${identifier}: ${error.message}`);
    throw error;
  }

  // eslint-disable-next-line global-require
  const sharedVolumes = require('../appLifecycle/sharedVolumes');
  // A file made on a volume that is catching up stands in the way of the one on its
  // way, and could be sent in its place: only the folder it comes into is made. A
  // container is created without the file, and started once the volume has caught up.
  const ownIsCatchingUp = !starting && sharedVolumes.volumeIsCatchingUp(appSpecifications, appId);
  const requiredPaths = mountParser.getRequiredLocalPaths(parsedMounts);
  log.info(`Ensuring ${requiredPaths.length} local path(s) exist for ${appId}`);

  // Create all required directories and files (appdata and additional mounts at same level)
  // eslint-disable-next-line no-restricted-syntax
  for (const pathInfo of requiredPaths) {
    // eslint-disable-next-line no-await-in-loop
    await ensureMountSource(`${appsFolder}${appId}`, pathInfo.name, pathInfo.isFile, { catchingUp: ownIsCatchingUp });
  }

  // Also ensure component reference paths exist — paths from OTHER components
  // that this component is trying to mount.
  const componentReferenceMounts = parsedMounts.allMounts.filter((mount) => (
    mount.type === mountParser.MountType.COMPONENT_PRIMARY
    || mount.type === mountParser.MountType.COMPONENT_DIRECTORY
    || mount.type === mountParser.MountType.COMPONENT_FILE
  ));

  if (componentReferenceMounts.length === 0) return;

  const catchingUp = new Set(starting ? [] : sharedVolumes.volumesCatchingUp(fullAppSpecs, appSpecifications));

  log.info(`Ensuring ${componentReferenceMounts.length} component reference path(s) exist for ${appId}`);

  // eslint-disable-next-line no-restricted-syntax
  for (const mount of componentReferenceMounts) {
    try {
      if (!fullAppSpecs) {
        throw new Error(`Component reference mount requires full app specifications: ${mount.containerPath}`);
      }

      let componentIdentifier;
      if (fullAppSpecs.version >= 4) {
        if (mount.componentIndex < 0 || mount.componentIndex >= fullAppSpecs.compose.length) {
          throw new Error(`Invalid component index: ${mount.componentIndex}`);
        }
        const componentName = fullAppSpecs.compose[mount.componentIndex].name;
        componentIdentifier = `${componentName}_${appName}`;
      } else {
        componentIdentifier = appName;
      }

      const componentAppId = dockerService.getAppIdentifier(componentIdentifier);

      // the referenced component's own volume must back anything we create there
      // eslint-disable-next-line no-await-in-loop
      const refVolumeMount = await ensureAppVolumeMounted(componentIdentifier);
      if (!refVolumeMount.mounted) {
        throw new Error(`Data volume for referenced component ${componentAppId} is not mounted (${refVolumeMount.reason})`);
      }
      // eslint-disable-next-line no-await-in-loop
      await recordImageMovedIfFound(appName, componentIdentifier, refVolumeMount);

      // eslint-disable-next-line no-await-in-loop
      await ensureMountSource(`${appsFolder}${componentAppId}`, mount.subdir, mount.isFile, { catchingUp: catchingUp.has(componentAppId) });
    } catch (error) {
      log.error(`Failed to ensure component reference path exists: ${error.message}`);
      throw error;
    }
  }
}

module.exports = {
  FilesystemCheck,
  isVolumeDamaged,
  isVolumeLost,
  repairVolume,
  verifyAppVolumeMount,
  placementVolumesInGib,
  isOnReadOnlyFilesystem,
  ensureMountPathsExist,
  settleMountedVolume,
  restTopLevelAsSpecified,
  settleFileMounts,
  moveUnclaimedEntries,
  isPathMounted,
  readMounts,
  getVolumeFilePath,
  checkResize,
  resizeVolume,
  wouldShrink,
  shrinkPlan,
  makeShrinkCopy,
  swapInShrinkCopy,
  removeShrinkCopy,
  removeShrinkLeftovers,
  setOnUnawaitedCheckEnded,
  setVolumeLook,
  forgetVolume,
  mountFault,
  resolveShrinkIntent,
  shrinkMountPoint,
  imageFsType,
  imageFsUuid,
  mountedImagePath,
  useDirectIo,
  recordNewVolumeImage,
  recordVolumeImage,
  getComponentAppIdsFromVolumeFiles,
  ensureAppVolumeMounted,
  unfinishedImagePath,
  stagedContentsPath,
  removeUnfinishedVolume,
};
