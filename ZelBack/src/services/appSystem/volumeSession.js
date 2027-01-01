const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const deviceHelper = require('../deviceHelper');
const serviceHelper = require('../serviceHelper');
const syncthingService = require('../syncthingService');
const verificationHelper = require('../verificationHelper');
const {
  sanitizePath, verifyRealPath, verifyRealPathOfExistingPath, realLandingPath,
} = require('../utils/pathSecurity');
const { appsFolder, APP_NAME_REGEX, APP_NAME_REGEX_LEGACY } = require('../utils/appConstants');
const {
  STAGING_ROOT, FILE_MOUNTS_FOLDER, stagingRelative, isReservedName, isSyncedRootName,
} = require('./volumeReservedNames');
const fileMounts = require('./fileMounts');
const volumeTopLevel = require('./volumeTopLevel');
const { heldLines } = require('./syncthingIgnorePolicy');
const { measureTree, BLOCK_UNIT } = require('../utils/treeSize');
const { Privilege, authOf } = require('../utils/privileges');
const log = require('../../lib/log');

// The node's folders below the top folder, relative to the mount.
const NODE_FOLDERS_BELOW_TOP = volumeTopLevel.NODE_FOLDERS.filter((name) => path.dirname(name) !== '.');

/**
 * The node's folder below the top folder that a path is, if it is one.
 * @param {string} realMount Where the mount really is.
 * @param {string} landsAt Where the path lands.
 * @returns {string|undefined} The folder's name relative to the mount.
 */
function nodeFolderAt(realMount, landsAt) {
  return NODE_FOLDERS_BELOW_TOP.find((name) => landsAt === path.join(realMount, name));
}

/**
 * The refusal of a change to one of the node's folders in a volume.
 * @param {string} name The folder, relative to the mount.
 * @returns {Error}
 */
function nodeFolderIsFixed(name) {
  const error = new Error(`${name} is the node's own folder, and only the node makes or removes it. Work inside it.`);
  error.name = 'NodeFolderFixed';
  error.code = 409;
  return error;
}

/**
 * The refusal of a change to the entries of a volume's top folder.
 * @returns {Error}
 */
function topLevelIsFixed() {
  const error = new Error('The top level of the volume is fixed. Work inside appdata, backup or one of the app\'s mounts.');
  error.name = 'TopLevelFixed';
  error.code = 409;
  return error;
}

/**
 * Where an app's volume is mounted inside the executor container. Operands in
 * argv are always expressed relative to this, never as host paths.
 */
const WORK_ROOT = '/work';

/**
 * Fraction of the required bytes held back on a capacity check. The measurement
 * races with whatever the application is writing, and a copy rounds every file
 * up to a filesystem block, so an exact fit is not a fit.
 */
const SPACE_HEADROOM = 1.05;

/**
 * A path inside one app's volume that has passed every containment check.
 *
 * Deliberately not a string. The executor accepts only these, so a handler that
 * skips the guards produces code that does not run rather than an endpoint that
 * is quietly unsafe - the checks are structural instead of a convention each
 * handler has to remember.
 *
 * Instances come only from VolumeSession. The constructor is not exported.
 */
class VolumePath {
  #hostPath;

  #relative;

  constructor(hostPath, relative, brand) {
    if (brand !== VolumePath) {
      throw new Error('VolumePath cannot be constructed directly - use VolumeSession.resolve');
    }
    this.#hostPath = hostPath;
    this.#relative = relative;
  }

  /**
   * The path as the executor container sees it. This is what goes into argv.
   *
   * Host paths never appear in a command: the container binds the volume at
   * WORK_ROOT and has nothing else mounted, so a path that somehow escaped the
   * checks would name a file that does not exist in there. That is a second
   * barrier which does not depend on the checks being right.
   */
  get containerPath() {
    return this.#relative === '' ? WORK_ROOT : path.posix.join(WORK_ROOT, this.#relative);
  }

  /** The resolved host path. For stat/realpath only - never for argv. */
  get hostPath() {
    return this.#hostPath;
  }

  /** Path relative to the mount root; '' is the root itself. */
  get relative() {
    return this.#relative;
  }
}

/**
 * Resolve which volume an (app, component) pair names, WITHOUT authorising.
 *
 * Internal callers - backup, restore, the reconciler, the boot sweep - act with
 * no request and no user, so they need this. Request paths must use openVolume
 * instead; see the note there for why that split exists rather than an
 * authorise-or-not flag on one function.
 *
 * @param {string} appname
 * @param {string} component - the component, or 'null' for the flat
 *   single-component form whose identifier is the bare app name
 * @returns {Promise<{mount: string, availableBytes: number, identifier: string}>}
 */
async function resolveVolumeMount(appname, component) {
  if (!appname) throw new Error('appname parameter is mandatory');
  if (!component) throw new Error('component parameter is mandatory');

  // Validated before either value reaches a comparison or a path. The charsets
  // happen to make the identifier unambiguous - neither may contain the
  // underscore that separates them - but that is a property to assert, not one
  // to rely on silently.
  if (!APP_NAME_REGEX.test(appname)) {
    throw new Error('appname contains disallowed characters');
  }
  if (component !== 'null' && !APP_NAME_REGEX_LEGACY.test(component)) {
    throw new Error('component contains disallowed characters');
  }

  const identifier = component === 'null' ? `flux${appname}` : `flux${component}_${appname}`;

  // SELECTED from the kernel's mount table, never built with path.join. FluxOS
  // holds the docker socket, so whatever decides a bind source decides host
  // access; sourcing the candidates from findmnt means a request can only ever
  // name a filesystem that is already mounted as an app volume. The worst a
  // hostile appname achieves is matching nothing.
  const mounts = await deviceHelper.listMountedFilesystems();
  const matched = mounts.filter((mount) => path.basename(mount.target) === identifier);

  if (!matched.length) throw new Error('Application volume not found');
  // Never [0]. One identifier resolving to several mounts means the assumption
  // behind this lookup no longer holds, and picking one silently operates on
  // arbitrary data - a restore into the wrong one overwrites what is live.
  if (matched.length > 1) {
    throw new Error(`${identifier} resolves to ${matched.length} mounts; refusing to guess`);
  }

  const [volume] = matched;
  // A mount table row that is not under the apps folder is not an app volume,
  // whatever its basename looks like.
  if (!volume.target.startsWith(appsFolder)) {
    throw new Error(`${identifier} is mounted outside the apps folder; refusing to use it`);
  }

  return { mount: volume.target, availableBytes: volume.availableBytes, identifier };
}

/**
 * A resolved, authorised handle on one app's volume.
 *
 * Obtain one with openVolume. Every path that reaches the executor comes from
 * resolve() or staging() on one of these.
 */
class VolumeSession {
  #mount;

  #availableBytes;

  #identifier;

  #owner;

  #readOnlyCopy;

  constructor(mount, availableBytes, identifier, owner, brand, readOnlyCopy = false) {
    if (brand !== VolumeSession) {
      throw new Error('VolumeSession cannot be constructed directly - use openVolume');
    }
    this.#mount = mount;
    this.#availableBytes = availableBytes;
    this.#identifier = identifier;
    this.#owner = owner;
    this.#readOnlyCopy = readOnlyCopy;
  }

  /** Host mount path. This, and only this, is the executor's bind source. */
  get mount() {
    return this.#mount;
  }

  /** Free bytes on the volume, from the mount table row that resolved it. */
  get availableBytes() {
    return this.#availableBytes;
  }

  get identifier() {
    return this.#identifier;
  }

  /**
   * The FluxID this session was opened by, or null.
   *
   * Carried so an operation started from it is registered against the same
   * identity the status resource checks on a poll - otherwise a caller could
   * not read back the job they just started.
   */
  get owner() {
    return this.#owner;
  }

  /**
   * Turn a caller-supplied relative path into a VolumePath, or throw.
   *
   * Runs the lexical checks (null bytes, backslashes, absolute paths, traversal,
   * the character allowlist) and then the symlink-resolved containment check. A
   * directory inside the mount can itself be a symlink pointing anywhere on the
   * host, so the string check alone is not sufficient.
   *
   * @param {string} userPath - relative to the mount root
   * @param {{mustExist?: boolean, allowRoot?: boolean, allowReserved?: boolean, allowFileMountsFolder?: boolean}} [options]
   *   allowFileMountsFolder for the one caller that names the file-mounts folder itself and then
   *   resolves each entry it writes there
   * @returns {Promise<VolumePath>}
   */
  async resolve(userPath, options = {}) {
    const {
      mustExist = false, allowRoot = false, allowReserved = false, allowFileMountsFolder = false,
    } = options;

    let hostPath = sanitizePath(userPath, this.#mount);
    let relative = path.relative(this.#mount, hostPath);

    // A file mount is the file of its name in the volume's file-mounts folder,
    // and is addressed there or by its name alone at the volume's top.
    const isFileMount = relative !== '' && !relative.includes(path.sep) && await fileMounts.holds(this.#mount, relative);
    if (isFileMount) {
      hostPath = path.join(this.#mount, FILE_MOUNTS_FOLDER, relative);
      relative = path.join(FILE_MOUNTS_FOLDER, relative);
    }

    if (!allowRoot && relative === '') {
      throw new Error('Refusing to operate on the volume root');
    }

    // The parent is checked because a directory inside the mount can itself be
    // a symlink pointing anywhere on the host. The volume root is the exception:
    // its parent is outside the mount by definition, and the mount IS the trust
    // boundary, so it is verified directly instead.
    const parent = relative === '' ? hostPath : path.dirname(hostPath);
    await verifyRealPathOfExistingPath(parent, this.#mount);

    // Names in the volume root that are not the owner's: syncthing's control
    // files, the filesystem's own recovery directory, and what an interrupted
    // operation leaves for the boot sweep. Refused here rather than at each
    // endpoint because every one of them arrives through this method, and being
    // able to write one of these is being able to stop a folder replicating or
    // to hand the sweep its input.
    //
    // Root only: these mean something to the reader that looks for them there
    // and nowhere else, and reserving them deeper would take names away from
    // the owner inside their own data.
    //
    // Which root is decided from where the path LANDS, not from how it was
    // spelled. An app can `ln -s . here` inside its own volume and reach the
    // root as `here/.stignore`: that carries a separator, so a test on the
    // string never fires, and it resolves inside the mount, so containment is
    // satisfied. Both are true, and neither is the question being asked.
    //
    // Both sides are where a path lands (realLandingPath): the deepest part that
    // exists, resolved, with the rest appended. A folder that does not exist yet
    // is therefore placed where a create would put it, whether it is spelled
    // directly (`.flux-op/<id>` on a volume that has never run an operation) or
    // below a link (`mine/new/<id>` with `mine -> .flux-op`).
    //
    // This used to run only for a name that was reserved at all, so that the
    // ordinary path cost nothing. It cannot: reaching into the staging subtree
    // needs no reserved name anywhere in the path. The two realpath calls are
    // now paid by every resolve, which is per file operation and never per
    // directory entry - the listing filter tests names directly and does not
    // come through here - and every one of those calls already spawns a
    // container.
    //
    // STAGING IS A SUBTREE, NOT A NAME. The other reserved names are files the
    // owner must not replace; the staging directory has children, and they are
    // what a live operation is writing into. Refusing the name alone would leave
    // `.flux-op/<id>` reachable - an unreserved basename under an unreserved
    // parent - so the whole subtree is refused. It was enough to check the
    // basename while staging was a flat `.flux-op-<id>` at the root, because
    // then the name WAS the thing and it had no inside.
    //
    // Checked on where the path lands, like the rule above and for the same
    // reason: an app can `ln -s .flux-op mine` and ask for `mine/<id>`, which
    // names nothing reserved and arrives in the same place.
    if (!allowReserved && relative !== '') {
      const [realParent, realMount] = await Promise.all([
        realLandingPath(parent, this.#mount),
        realLandingPath(this.#mount, this.#mount),
      ]);
      // Where it would land cannot be known: a link on the way resolves nowhere.
      if (!realParent || !realMount) throw new Error(`${relative} is not an application's to write`);
      const realStaging = path.join(realMount, STAGING_ROOT);
      const insideStaging = realParent === realStaging
        || realParent.startsWith(`${realStaging}${path.sep}`);
      // The file-mounts folder holds the specification's file mounts and nothing
      // else, as the top folder holds its mounts: a path there is a file mount's
      // file or it is refused, wherever the path asked for lands. The folder
      // itself is named only by a caller that resolves each entry it writes.
      const realFileMounts = path.join(realMount, FILE_MOUNTS_FOLDER);
      const name = path.basename(hostPath);
      const isTheFolder = realParent === realMount && name === FILE_MOUNTS_FOLDER;
      const belowTheFolder = realParent.startsWith(`${realFileMounts}${path.sep}`);
      const inTheFolder = realParent === realFileMounts;
      const notAFileMount = belowTheFolder
        || (isTheFolder && !allowFileMountsFolder)
        || (inTheFolder && !isFileMount && !(await fileMounts.isMountFile(realMount, name)));
      if (insideStaging || notAFileMount || (realParent === realMount && isReservedName(name))) {
        throw new Error(`${relative} is not an application's to write`);
      }
    }

    // Operations act on a link rather than through it (mv, rm and cp -a all
    // do), so verifying a link's TARGET would reject legitimate work on a
    // dangling one. The parent check above still holds.
    let isSymbolicLink = false;
    try {
      const stats = await fs.lstat(hostPath);
      isSymbolicLink = stats.isSymbolicLink();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (mustExist) throw new Error(`${relative} does not exist`);
    }
    if (!isSymbolicLink) {
      await verifyRealPath(hostPath, this.#mount);
    }

    return new VolumePath(hostPath, relative, VolumePath);
  }

  /**
   * Refuse a write that would land in the replicated part of a copy that
   * follows another node's.
   *
   * Syncthing never sends a receiveonly folder's changes, and a synced
   * single-writer standby reverts them, so a write to the replicated tree there
   * would be lost without the owner being told. What .stignore keeps off the
   * network is this node's alone and is never reverted: /backup above all,
   * where a backup taken from the standby - the quiescent instance, which is
   * where a backup is meant to be taken - writes its archive. Refusing those
   * too, as openVolume once did for the whole volume, broke every backup tool
   * that archives on the standby, and protected nothing.
   *
   * Decided from where each path LANDS, like the reserved-name rule in
   * resolve(): an app can `ln -s ../appdata backup/in` and name `backup/in/x`,
   * which is spelled under /backup and written into appdata. A target is
   * followed to the end, link included: an upload's files go INSIDE its folder,
   * and a merge or overwrite goes through whatever is at the destination. A
   * part that does not exist yet is placed below the deepest one that does,
   * which is where `mkdir -p` creates it. Removals, which act on an entry
   * itself, go through refuseReadOnlyRemoval instead.
   *
   * A session on a sendreceive copy, or one with no folder, refuses nothing.
   *
   * @param {...VolumePath} targets - every path the operation creates, writes into or replaces
   */
  async refuseReadOnlyWrite(...targets) {
    await this.#refuseReadOnly(targets, true);
  }

  /**
   * refuseReadOnlyWrite for entries an operation takes away - a remove's
   * target, a rename's or a move's source - judged by where the ENTRY is, not
   * where it points: removing `backup/in`, a link into appdata, unlinks the
   * link in backup/ and leaves appdata alone.
   *
   * @param {...VolumePath} entries
   */
  async refuseReadOnlyRemoval(...entries) {
    await this.#refuseReadOnly(entries, false);
  }

  async #refuseReadOnly(targets, followLeaf) {
    if (!this.#readOnlyCopy) return;
    const realMount = await realLandingPath(this.#mount, this.#mount);
    // eslint-disable-next-line no-restricted-syntax
    for (const target of targets) {
      if (!(target instanceof VolumePath)) {
        throw new Error('refuseReadOnlyWrite requires VolumePaths');
      }
      let landsAt = null;
      if (followLeaf || target.relative === '') {
        // eslint-disable-next-line no-await-in-loop
        landsAt = await realLandingPath(target.hostPath, this.#mount);
      } else {
        // eslint-disable-next-line no-await-in-loop
        const parent = await realLandingPath(path.dirname(target.hostPath), this.#mount);
        landsAt = parent && path.join(parent, path.basename(target.hostPath));
      }
      // Unknown (a dangling link on the way), the volume root, anything outside
      // it, or under a replicated root name.
      const rootName = landsAt && realMount ? path.relative(realMount, landsAt).split(path.sep)[0] : '';
      // eslint-disable-next-line no-await-in-loop
      const lines = await heldLines(this.#identifier);
      // Not known to be kept off the network is refused as replicated.
      if (!rootName || rootName === '..' || !lines || isSyncedRootName(rootName, lines)) {
        const error = new Error('This node holds a read-only copy of this app\'s data, which follows the node running the app. Make changes on that node.');
        error.name = 'ReadOnlyCopy';
        error.code = 409;
        throw error;
      }
    }
  }

  /**
   * Resolve a source and destination together, applying every guard that only
   * makes sense for a pair.
   *
   * @param {string} source
   * @param {string} destination
   * @returns {Promise<{source: VolumePath, destination: VolumePath}>}
   */
  async pair(source, destination) {
    const [paired] = await this.pairAll([source], destination);
    return paired;
  }

  /**
   * Resolve several sources against one destination, applying every guard that
   * only makes sense for a pair to each source.
   *
   * All the two-operand endpoints go through here, through pair() for a single
   * source, so the guard set stays in one reviewable place rather than being
   * re-inlined per endpoint. The destination is resolved once: it is the same
   * path for every source, and the checks are made against that one answer.
   *
   * Sources are resolved one at a time. Resolving is filesystem work on the
   * thread pool every other request shares, and a list resolved all at once
   * queues the whole of it ahead of them.
   *
   * `destination` is the full target path INCLUDING the new name, not the
   * parent directory - which is what keeps -T semantics identical between copy
   * and move and removes the paste-into versus paste-as ambiguity.
   *
   * Whether an occupied destination is refused is NOT decided here. It is the
   * publish's `noReplace`, which refuses as part of the rename rather than from
   * a look taken beforehand - the application whose volume this is writes to it
   * throughout, so a verdict reached here is about a moment that has passed by
   * the time the container runs.
   *
   * @param {string[]} sources
   * @param {string} destination
   * @returns {Promise<Array<{source: VolumePath, destination: VolumePath}>>}
   */
  async pairAll(sources, destination) {
    const to = await this.resolve(destination);

    // '' means identical; a '..'-prefixed or absolute result means the two sit
    // on separate branches. Anything else means one holds the other.
    //
    // Compared this way rather than by string prefix, which reads photos-2024 as
    // living inside photos.
    const holds = (ancestor, descendant) => {
      const within = path.relative(ancestor.hostPath, descendant.hostPath);
      return Boolean(within) && !within.startsWith('..') && !path.isAbsolute(within);
    };

    const paired = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const source of sources) {
      // eslint-disable-next-line no-await-in-loop
      const from = await this.resolve(source, { mustExist: true });

      if (from.hostPath === to.hostPath) {
        throw new Error(`${from.relative} is both the source and the destination`);
      }

      // For a directory copy this recurses until the volume fills.
      if (holds(from, to)) {
        throw new Error(`Destination ${to.relative} is inside source ${from.relative}`);
      }

      // The other direction, which only overwrite lets through: replacing
      // photos with photos/2024. Displacing the destination takes the source
      // inside it with it, and completing the operation any other way would
      // delete everything else in photos, which the caller never named.
      //
      // Refused here as well as in the image so the caller is told in a
      // sentence rather than through a container's exit code. The image refuses
      // it too, because that invariant is not one it should hold on trust from
      // a caller.
      if (holds(to, from)) {
        throw new Error(`Destination ${to.relative} contains source ${from.relative}`);
      }
      paired.push({ source: from, destination: to });
    }
    return paired;
  }

  /**
   * Refuses a write that would change the entries of the volume's top folder.
   *
   * The top folder is fixed (volumeTopLevel): it holds what the containers bind
   * and the node's own folders, and an owner's work goes inside those. Decided
   * from where each path LANDS, as the reserved-name rule in resolve() is:
   * `ln -s .. appdata/up` makes `appdata/up/new` an entry of the top folder. A
   * target is followed to the end: a folder already at the top is written INTO,
   * which is allowed; anything else there would have to be made or replaced.
   *
   * The node's folders below the top (volumeTopLevel.NODE_FOLDERS) are held the
   * same way: one that is there is written INTO, and nothing else is put at its name.
   *
   * @param {...VolumePath} targets - every path the operation creates, writes into or replaces
   * @throws {Error} When a target is the top folder, or an entry of it or the name of one of the node's folders that is not a folder there.
   */
  async refuseTopLevelWrite(...targets) {
    const realMount = await realLandingPath(this.#mount, this.#mount);
    // eslint-disable-next-line no-restricted-syntax
    for (const target of targets) {
      if (!(target instanceof VolumePath)) throw new Error('refuseTopLevelWrite requires VolumePaths');
      // eslint-disable-next-line no-await-in-loop
      const landsAt = await realLandingPath(target.hostPath, this.#mount);
      if (!landsAt || landsAt === realMount) throw topLevelIsFixed();
      const nodeFolder = nodeFolderAt(realMount, landsAt);
      if (path.dirname(landsAt) === realMount || nodeFolder) {
        // eslint-disable-next-line no-await-in-loop
        const isFolder = await fs.stat(landsAt).then((stats) => stats.isDirectory(), () => false);
        if (!isFolder) throw nodeFolder ? nodeFolderIsFixed(nodeFolder) : topLevelIsFixed();
      }
    }
  }

  /**
   * Refuses an operation that would put something other than a plain file where
   * a file mount's file is: a link or a folder there is one no container is
   * started on.
   *
   * @param {{source: VolumePath, destination: VolumePath}} pair - the entry an operation places, and where
   * @returns {Promise<void>}
   * @throws {Error} When the destination is a file mount's file and the source is not a plain file.
   */
  async refuseNotPlainAsFileMount({ source, destination }) {
    const [folder, name, ...deeper] = destination.relative.split(path.sep);
    if (folder !== FILE_MOUNTS_FOLDER || !name || deeper.length) return;
    const stats = await fs.lstat(source.hostPath);
    if (!stats.isFile()) {
      const error = new Error(`${name} is a file the app mounts, and only a plain file can replace it.`);
      error.name = 'NotAPlainFile';
      error.code = 409;
      throw error;
    }
  }

  /**
   * refuseTopLevelWrite for entries an operation takes away - a remove's
   * target, a rename's or a move's source - judged by where the ENTRY is.
   *
   * One of the node's folders below the top stays as well. Anything else at such
   * a name is the owner's to remove: a volume can hold a link or a file there
   * from before the node made the folder.
   *
   * @param {...VolumePath} entries
   * @throws {Error} When an entry is one of the top folder's, a file mount's file in the file-mounts folder, or one of the node's folders.
   */
  async refuseTopLevelRemoval(...entries) {
    const realMount = await realLandingPath(this.#mount, this.#mount);
    // eslint-disable-next-line no-restricted-syntax
    for (const entry of entries) {
      if (!(entry instanceof VolumePath)) throw new Error('refuseTopLevelRemoval requires VolumePaths');
      // eslint-disable-next-line no-await-in-loop
      const parent = entry.relative === '' ? null : await realLandingPath(path.dirname(entry.hostPath), this.#mount);
      if (!parent || parent === realMount) throw topLevelIsFixed();
      // A file mount's file stays where its mount is, as the entries of the top folder do.
      // eslint-disable-next-line no-await-in-loop
      if (parent === path.join(realMount, FILE_MOUNTS_FOLDER) && await fileMounts.isMountFile(realMount, path.basename(entry.hostPath))) throw topLevelIsFixed();
      const landsAt = path.join(parent, path.basename(entry.hostPath));
      const nodeFolder = nodeFolderAt(realMount, landsAt);
      // eslint-disable-next-line no-await-in-loop
      if (nodeFolder && await fs.lstat(landsAt).then((stats) => stats.isDirectory(), () => false)) throw nodeFolderIsFixed(nodeFolder);
    }
  }

  /**
   * A fresh staging directory inside the volume.
   *
   * Everything is written here and renamed into place only on success, which is
   * what makes the guarantees the endpoints advertise true: a cancelled copy
   * and an extraction that trips its size cap on entry 900 of 1000 both leave
   * nothing the user can see, and an operation abandoned by a FluxOS restart
   * leaves a directory a boot sweep can recognise and reclaim.
   *
   * @returns {VolumePath}
   */
  staging() {
    const relative = stagingRelative(crypto.randomUUID());
    return new VolumePath(path.join(this.#mount, relative), relative, VolumePath);
  }

  /**
   * A staging DIRECTORY with the operation's result entry inside it.
   *
   * For an operation whose tool writes scratch beside its output: Info-ZIP
   * builds an archive in a temp file in the output's directory, and at the
   * volume root that temp - ziXXXXXX, outside the shape the sweep may delete -
   * survived a SIGKILL forever, replicated mid-write, and sat in the owner's
   * listing. Inside the minted directory, the temp, a partial result and the
   * entry are one reclaim. The executor creates the directory and reclaims it
   * whole.
   *
   * The entry is named after the destination it will become, because the tool
   * writes THAT name and flux-op inspects it by name afterwards: zip appends
   * .zip to a name carrying no extension, so an entry called `result` is
   * written as `result.zip` and the inspection then lstats a path that does not
   * exist. Using the destination's own basename - which archiveFormat has
   * already required to be a valid archive extension - means the tool is given
   * the exact name it writes, and nothing is mutated.
   *
   * Takes the destination as a VolumePath, not a string: the name comes from a
   * path resolve() already produced, so this is not a second place a caller
   * string becomes a trusted path, and a basename cannot traverse.
   *
   * @param {VolumePath} destination the resolved path this result becomes
   * @returns {{directory: VolumePath, entry: VolumePath}}
   */
  stagingDir(destination) {
    if (!(destination instanceof VolumePath)) {
      throw new Error('stagingDir must be given the destination VolumePath to name its result after');
    }
    const directory = stagingRelative(crypto.randomUUID());
    const relative = path.posix.join(directory, path.posix.basename(destination.relative));
    return {
      directory: new VolumePath(path.join(this.#mount, directory), directory, VolumePath),
      entry: new VolumePath(path.join(this.#mount, relative), relative, VolumePath),
    };
  }

  /**
   * Whether this path is a directory, following nothing.
   *
   * A symlink answers false however it resolves, which is what the callers
   * want: an archiver is given the link itself, not the tree behind it.
   *
   * @param {VolumePath} volumePath
   * @returns {Promise<boolean>}
   */
  // eslint-disable-next-line class-methods-use-this
  async isDirectory(volumePath) {
    if (!(volumePath instanceof VolumePath)) {
      throw new Error('isDirectory requires a VolumePath');
    }
    const stats = await fs.lstat(volumePath.hostPath).catch((error) => {
      if (error.code === 'ENOENT') throw new Error(`${volumePath.relative} does not exist`);
      throw error;
    });
    return stats.isDirectory();
  }

  /**
   * The directory containing this path.
   *
   * Built rather than resolved: the path it derives from has already passed
   * every guard, and its parent was itself checked for containment on the way
   * through. Re-resolving would re-run those checks against a volume the app
   * can change underneath us, which is a second answer to a settled question
   * rather than a stronger one.
   *
   * @param {VolumePath} volumePath
   * @returns {VolumePath}
   */
  parent(volumePath) {
    if (!(volumePath instanceof VolumePath)) {
      throw new Error('parent requires a VolumePath');
    }
    const relative = path.dirname(volumePath.relative);
    // dirname of a top-level entry is '.', which as a relative path means the
    // mount root - the form VolumePath spells ''.
    const normalised = relative === '.' ? '' : relative;
    return new VolumePath(path.join(this.#mount, normalised), normalised, VolumePath);
  }

  /**
   * Byte cost of an operation whose source is this path.
   *
   * Symlinks measure zero - cp -a and the archivers copy the link, not what it
   * points at.
   *
   * NOTE: this reads the volume from the FluxOS process. When FluxOS is demoted
   * to an unprivileged system user it will no longer be able to, and this moves
   * into the executor alongside everything else that touches app data.
   *
   * @param {VolumePath} volumePath
   * @returns {Promise<number>} bytes
   */
  // eslint-disable-next-line class-methods-use-this
  async measure(volumePath) {
    if (!(volumePath instanceof VolumePath)) {
      throw new Error('measure requires a VolumePath');
    }
    const stats = await fs.lstat(volumePath.hostPath).catch((error) => {
      if (error.code === 'ENOENT') throw new Error(`${volumePath.relative} does not exist`);
      throw error;
    });
    if (stats.isSymbolicLink()) return 0;

    // What it OCCUPIES, not what it says. This figure is handed to
    // requireSpace, which compares it against the volume's free space - a count
    // of blocks - and a file occupies whole blocks. A directory of ten thousand
    // one-byte files reports ten kilobytes for itself and costs forty megabytes,
    // so measuring what the files say passes a copy that cannot fit.
    const size = stats.isDirectory()
      ? await measureTree(volumePath.hostPath, fs, { occupied: true })
      : stats.blocks * BLOCK_UNIT;

    // An ESTIMATE, and low rather than high when it is wrong. The lstat above
    // throws on a source that cannot be reached at all, but measureTree skips
    // an entry it cannot stat and walks nothing under a directory it cannot
    // open - and this runs in the FluxOS process, root on ArcaneOS and an
    // ordinary user elsewhere, so a directory the app made private to its own
    // uid is exactly that case.
    //
    // Which is what it is for: refusing an operation early and in a sentence,
    // before anything starts. What makes the operation SAFE is the byte ceiling
    // its executor run carries - applied to what actually lands, by a container
    // that can read every part of the volume.
    return size;
  }

  /**
   * Throw unless `requiredBytes` plus headroom fits in the volume.
   *
   * Fails closed: a capacity that cannot be established is a refusal, because
   * an operation that runs out of space partway leaves a partial tree the user
   * has to identify and clean up, having consumed the space it failed to need.
   *
   * @param {number} requiredBytes
   */
  requireSpace(requiredBytes) {
    if (!Number.isFinite(this.#availableBytes)) {
      throw new Error('Unable to determine free space on the application volume');
    }
    const needed = Math.ceil(requiredBytes * SPACE_HEADROOM);
    if (needed > this.#availableBytes) {
      throw new Error(`Not enough free space: ${needed} bytes required, ${this.#availableBytes} bytes available`);
    }
  }

  /**
   * Throw unless the volume has room for anything at all.
   *
   * For the operations whose size cannot be known in advance - an extraction,
   * an archive, an upload - where the byte ceiling is the only bound and IS
   * the volume's free space. A full volume makes that ceiling zero, and a
   * ceiling of zero is how the executor and the image both spell "no ceiling
   * was asked for", so an operation with nothing else protecting it would run
   * unbounded until the filesystem refused a write. Refused here instead, before a container
   * starts, which is also where the caller gets a sentence rather than whatever
   * tar says about ENOSPC.
   */
  requireCapacity() {
    if (!Number.isFinite(this.#availableBytes)) {
      throw new Error('Unable to determine free space on the application volume');
    }
    if (this.#availableBytes <= 0) {
      throw new Error('No free space on the application volume');
    }
  }
}

/**
 * Whether this node's copy of a volume follows another node's.
 *
 * A primary its owner stopped to work on keeps its folder sendreceive and is
 * not one. The session refuses writes into the replicated tree of one - see
 * refuseReadOnlyWrite - and lets through what never leaves this node.
 *
 * A syncthing that cannot be asked answers no: most volumes have no folder at
 * all, and an outage must not take every app's file browser with it.
 *
 * @param {string} identifier - The volume's component identifier, which is its folder id
 * @returns {Promise<boolean>}
 */
async function isReadOnlyCopy(identifier) {
  let folders;
  try {
    folders = await syncthingService.getConfigFolders();
  } catch (error) {
    log.warn(`isReadOnlyCopy - could not read the syncthing folders for ${identifier}: ${error.message}`);
    return false;
  }
  const folder = Array.isArray(folders) ? folders.find((f) => f.id === identifier) : null;
  return folder?.type === 'receiveonly';
}

/**
 * The authorised way to reach an app's volume from a request.
 *
 * --- Why authorisation lives here and not in each handler ---
 *
 * The check this makes is OBJECT-level - "is this caller the owner of THIS
 * app" - not route-level - "is this caller logged in". The industry splits
 * those deliberately, and puts them in different places:
 *
 *   route-level   middleware, above the handler (express middleware, rails
 *                 before_action, spring security filters)
 *   object-level  fused with the lookup that fetches the object, so the
 *                 unauthorised object cannot be obtained at all (django's
 *                 get_object_or_404 over a user-scoped queryset, rails
 *                 pundit's policy_scope)
 *
 * Object-level checks are fused because the failure mode of scattering them is
 * that one gets forgotten, and that omission is invisible - the endpoint works
 * perfectly for its author. It is the most commonly missed check in the field:
 * Broken Object Level Authorization is number one on the OWASP API Security
 * Top 10.
 *
 * --- Why two functions rather than one with a flag ---
 *
 * resolveVolumeMount exists unauthorised for callers that genuinely have no
 * user: backup, restore, the reconciler, the boot sweep. Serving both from one
 * function would mean a `skipAuth` argument, and a guarantee that can be
 * switched off by a boolean is weaker than no guarantee at all, because it
 * reads as safe. Two names, one of which is the only thing request paths may
 * use, is the same shape django and rails settled on.
 *
 * @param {object} req - express request. appname and component are read from
 *   the JSON body for the endpoints that POST one, and from params or query for
 *   the older GET endpoints that still take them there.
 * @param {{privilege?: string}} [options]
 * @returns {Promise<VolumeSession>}
 */
async function openVolume(req, options = {}) {
  // This default is the gate on eight endpoints that write to a customer's app
  // volume - create, rename, move, copy, compress, extract, upload and remove -
  // and no caller overrides it. appownerorfluxteam refuses the node operator,
  // because uploading into, rewriting or deleting the data of an app you only
  // host is not the node operator's to do.
  const { privilege = Privilege.APP_OWNER_OR_FLUX_TEAM } = options;

  const { body } = req;
  const appname = req.params.appname || req.query.appname || body.appname || '';
  const component = req.params.component || req.query.component || body.component || '';

  const authorized = await verificationHelper.verifyPrivilege(privilege, authOf(req), { appName: appname });
  if (!authorized) {
    // Carries the code so this reaches a client as the body
    // messageHelper.errUnauthorizedMessage() has always produced. Handlers used
    // to call that directly; they now throw, and dropping the 401 here would
    // silently change what every existing caller reads.
    const error = new Error('Unauthorized. Access denied.');
    error.name = 'Unauthorized';
    error.code = 401;
    throw error;
  }

  const { mount, availableBytes, identifier } = await resolveVolumeMount(appname, component);
  const readOnlyCopy = await isReadOnlyCopy(identifier);
  // Read after authorisation succeeded, so this is the identity that passed it.
  const auth = serviceHelper.ensureObject(authOf(req));
  const owner = (auth && auth.zelid) || null;
  return new VolumeSession(mount, availableBytes, identifier, owner, VolumeSession, readOnlyCopy);
}

/**
 * A session on a volume named by the mount table rather than by a request.
 *
 * The boot sweep has no user to authorise and no app name to look up - it walks
 * the mount table and acts on whatever app volumes are mounted. It still needs a
 * session, because every path the executor accepts comes from resolve() on one
 * of these: a caller with no user is exactly the caller that must not be given a
 * way around the containment checks.
 *
 * @param {{target: string, availableBytes: number}} mountRow - a row from
 *   deviceHelper.listMountedFilesystems
 * @returns {VolumeSession}
 */
function sessionForMountedVolume(mountRow) {
  const target = mountRow && mountRow.target;
  // The same rule resolveVolumeMount applies to what it selected: a mount that
  // is not under the apps folder is not an app volume, whatever it is called.
  if (!target || !target.startsWith(appsFolder)) {
    throw new Error(`${target} is not an app volume mount; refusing to use it`);
  }
  return new VolumeSession(
    target,
    mountRow.availableBytes,
    path.basename(target),
    // No user. The sweep acts for the node, and openVolume is the only path
    // that may record an owner, because it is the only one that checked.
    null,
    VolumeSession,
  );
}

module.exports = {
  openVolume,
  resolveVolumeMount,
  sessionForMountedVolume,
  VolumePath,
  VolumeSession,
  WORK_ROOT,
  SPACE_HEADROOM,
};
