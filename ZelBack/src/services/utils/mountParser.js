/**
 * Mount Parser Module
 *
 * Parses enhanced containerData syntax to support:
 * - Multiple independent mounts per component
 * - File mounts (not just directories)
 * - Cross-component volume sharing
 * - Backward compatibility with existing syntax
 *
 * Syntax:
 * - Primary: [flags]:<path>  (e.g., r:/data, g:/primary, /config)
 * - Component ref: <number>:<path>  (e.g., 0:/shared)
 * - Directory mount: m:<subdir>:<path>  (e.g., m:logs:/var/log)
 * - Local directory mount: ml:<subdir>:<path>  (e.g., ml:cache:/var/cache) - never replicated
 * - File mount: f:<filename>:<path>  (e.g., f:config.yaml:/etc/config.yaml)
 * - Component dir: c:<number>:<subdir>:<path>  (e.g., c:0:backups:/backups)
 * - Component file: cf:<number>:<filename>:<path>  (e.g., cf:0:cert.pem:/etc/ssl/cert.pem)
 */

const log = require('../../lib/log');
const { isReservedName, isLiteralIgnoreName, FILE_MOUNTS_FOLDER } = require('../appSystem/volumeReservedNames');

/**
 * Mount type enumeration
 */
const MountType = {
  PRIMARY: 'primary',
  DIRECTORY: 'directory',
  LOCAL_DIRECTORY: 'local_directory',
  FILE: 'file',
  COMPONENT_PRIMARY: 'component_primary',
  COMPONENT_DIRECTORY: 'component_directory',
  COMPONENT_FILE: 'component_file',
};

/**
 * Parse mount flags from the first segment
 * @param {string} segment - First part before colon
 * @returns {object} - { flags: string[], hasFlags: boolean }
 */
function parseMountFlags(segment) {
  const knownFlags = ['r', 'g', 's'];
  const flags = [];
  let hasFlags = false;

  // A flag segment consists ENTIRELY of known flag letters ('r', 'gs', 'rgs').
  // A word that merely contains them ('logs', 'config') is NOT a flag segment —
  // it falls through to the invalid-primary-syntax error like any other garbage,
  // rather than being silently adopted as a synced (g:/r:/s:) component. Paths
  // ('/var', '/usr') never match: '/' is not a flag letter.
  if (/^[rgs]+$/.test(segment)) {
    // eslint-disable-next-line no-restricted-syntax
    for (const flag of knownFlags) {
      if (segment.includes(flag)) {
        flags.push(flag);
        hasFlags = true;
      }
    }
  }

  return { flags, hasFlags };
}

/**
 * Validate mount path to prevent security issues
 * @param {string} path - Path to validate
 * @throws {Error} If path contains invalid characters
 */
function validateMountPath(path) {
  if (!path || typeof path !== 'string') {
    throw new Error('Mount path must be a non-empty string');
  }

  // Prevent directory traversal
  if (path.includes('..')) {
    throw new Error('Mount path cannot contain ".." (directory traversal)');
  }

  // Must be absolute path
  if (!path.startsWith('/')) {
    throw new Error('Mount path must be absolute (start with /)');
  }

  // Check for null bytes
  if (path.includes('\0')) {
    throw new Error('Mount path cannot contain null bytes');
  }
}

/**
 * Validate subdirectory/filename
 * @param {string} name - Subdirectory or filename
 * @throws {Error} If name is invalid
 */
function validateSubdirOrFilename(name) {
  if (!name || typeof name !== 'string') {
    throw new Error('Subdirectory/filename must be a non-empty string');
  }

  // Prevent directory traversal
  if (name.includes('/') || name.includes('..')) {
    throw new Error('Subdirectory/filename cannot contain "/" or ".."');
  }

  // Reserved names
  const reserved = ['appdata', 'backup', FILE_MOUNTS_FOLDER, '.', '..'];
  if (reserved.includes(name)) {
    throw new Error(`Subdirectory/filename cannot be a reserved name: ${reserved.join(', ')}`);
  }

  // The volume root also holds entries that are not the owner's, and a mount is
  // the one way an app reaches them: `.stignore` decides what leaves the node,
  // `.stfolder` is how syncthing knows the folder is mounted at all, and an
  // operation's staging is deleted underneath whoever holds it by the boot
  // sweep. Refused through the same predicate the file browser refuses them by,
  // so the two doors into that root cannot drift apart - which also means a name
  // that merely resembles a staging directory stays the owner's to use.
  if (isReservedName(name)) {
    throw new Error(`Subdirectory/filename cannot be a reserved name: ${name}`);
  }

  // Check for special characters that might cause issues
  const invalidChars = /[<>:"|?*\0]/;
  if (invalidChars.test(name)) {
    throw new Error('Subdirectory/filename contains invalid characters');
  }

  // Max length
  if (name.length > 255) {
    throw new Error('Subdirectory/filename too long (max 255 characters)');
  }
}

/**
 * Whether a mount is backed by this component's OWN volume, as opposed to another
 * component's. Stated once because every caller that creates, names or excludes a
 * path on this volume has to agree on the set, and a mount form added to one list
 * but not the others is invisible until an app uses it.
 * @param {object} mount - A parsed mount
 * @returns {boolean}
 */
function isLocalMount(mount) {
  return mount.type === MountType.PRIMARY
    || mount.type === MountType.DIRECTORY
    || mount.type === MountType.LOCAL_DIRECTORY
    || mount.type === MountType.FILE;
}

/**
 * Parse a single mount definition
 * @param {string} mountDef - Single mount definition from pipe-separated list
 * @param {number} index - Index in the mount list (0 = primary)
 * @returns {object} Parsed mount object
 */
function parseMountDefinition(mountDef, index) {
  if (!mountDef || typeof mountDef !== 'string') {
    throw new Error(`Invalid mount definition at index ${index}`);
  }

  const parts = mountDef.split(':');

  // Primary mount (first in list)
  if (index === 0) {
    const { flags, hasFlags } = parseMountFlags(parts[0]);

    let containerPath;
    if (hasFlags) {
      // Format: [flags]:<path>  (e.g., r:/data)
      if (parts.length !== 2) {
        throw new Error(`Invalid primary mount syntax: ${mountDef}`);
      }
      containerPath = parts[1];
    } else if (parts.length === 1) {
      // Format: <path>  (e.g., /data)
      containerPath = parts[0];
    } else {
      throw new Error(`Invalid primary mount syntax: ${mountDef}`);
    }

    validateMountPath(containerPath);

    return {
      type: MountType.PRIMARY,
      subdir: 'appdata', // Primary always uses appdata
      containerPath,
      flags,
      isFile: false,
    };
  }

  // Additional mounts
  const firstPart = parts[0];

  // Backward compatible: Component reference (e.g., 0:/shared, 1:/backup)
  if (/^\d+$/.test(firstPart)) {
    if (parts.length !== 2) {
      throw new Error(`Invalid component reference syntax: ${mountDef}`);
    }

    const componentIndex = parseInt(firstPart, 10);
    const containerPath = parts[1];

    validateMountPath(containerPath);

    return {
      type: MountType.COMPONENT_PRIMARY,
      componentIndex,
      subdir: 'appdata', // Component primary always uses appdata
      containerPath,
      flags: [],
      isFile: false,
    };
  }

  // New syntax: m:<subdir>:<path>
  if (firstPart === 'm') {
    if (parts.length !== 3) {
      throw new Error(`Invalid directory mount syntax: ${mountDef}. Expected m:<subdir>:<path>`);
    }

    const subdir = parts[1];
    const containerPath = parts[2];

    validateSubdirOrFilename(subdir);
    validateMountPath(containerPath);

    return {
      type: MountType.DIRECTORY,
      subdir,
      containerPath,
      flags: [],
      isFile: false,
    };
  }

  // ml:<subdir>:<path> - a directory on this component's own volume that syncthing
  // never replicates. The volume root IS the syncthing folder, so every other mount
  // form is synced whether or not that helps: a game's Steam content, a build cache,
  // anything a container can obtain again for free costs the cluster a full copy per
  // instance and a fresh copy on every change. The exclusion is asserted through
  // .stignore, which is derived from this spec and therefore identical on every node.
  //
  // Only ever a non-primary mount. The primary carries the component's sync mode, so
  // a local primary would be a component with no synced storage at all - which is
  // what a flagless primary already is.
  if (firstPart === 'ml') {
    if (parts.length !== 3) {
      throw new Error(`Invalid local directory mount syntax: ${mountDef}. Expected ml:<subdir>:<path>`);
    }

    const subdir = parts[1];
    const containerPath = parts[2];

    validateSubdirOrFilename(subdir);
    // This name is asserted as a syncthing ignore pattern, where the name has to stand
    // for itself - see isLiteralIgnoreName for what a pattern character does to it.
    if (!isLiteralIgnoreName(subdir)) {
      throw new Error(`Invalid local directory mount: ${mountDef}. A local directory's name may not contain * ? [ ] { } or \\, or begin or end with whitespace`);
    }
    validateMountPath(containerPath);

    return {
      type: MountType.LOCAL_DIRECTORY,
      subdir,
      containerPath,
      flags: [],
      isFile: false,
    };
  }

  // New syntax: f:<filename>:<path>
  if (firstPart === 'f') {
    if (parts.length !== 3) {
      throw new Error(`Invalid file mount syntax: ${mountDef}. Expected f:<filename>:<path>`);
    }

    const filename = parts[1];
    const containerPath = parts[2];

    validateSubdirOrFilename(filename);
    validateMountPath(containerPath);

    return {
      type: MountType.FILE,
      subdir: filename, // Store filename in subdir field for consistency
      containerPath,
      flags: [],
      isFile: true,
    };
  }

  // New syntax: c:<number>:<subdir>:<path>
  if (firstPart === 'c') {
    if (parts.length !== 4) {
      throw new Error(`Invalid component directory mount syntax: ${mountDef}. Expected c:<number>:<subdir>:<path>`);
    }

    const componentIndex = parseInt(parts[1], 10);
    if (Number.isNaN(componentIndex)) {
      throw new Error(`Invalid component index in: ${mountDef}`);
    }

    const subdir = parts[2];
    const containerPath = parts[3];

    validateSubdirOrFilename(subdir);
    validateMountPath(containerPath);

    return {
      type: MountType.COMPONENT_DIRECTORY,
      componentIndex,
      subdir,
      containerPath,
      flags: [],
      isFile: false,
    };
  }

  // New syntax: cf:<number>:<filename>:<path>
  if (firstPart === 'cf') {
    if (parts.length !== 4) {
      throw new Error(`Invalid component file mount syntax: ${mountDef}. Expected cf:<number>:<filename>:<path>`);
    }

    const componentIndex = parseInt(parts[1], 10);
    if (Number.isNaN(componentIndex)) {
      throw new Error(`Invalid component index in: ${mountDef}`);
    }

    const filename = parts[2];
    const containerPath = parts[3];

    validateSubdirOrFilename(filename);
    validateMountPath(containerPath);

    return {
      type: MountType.COMPONENT_FILE,
      componentIndex,
      subdir: filename, // Store filename in subdir field for consistency
      containerPath,
      flags: [],
      isFile: true,
    };
  }

  throw new Error(`Unknown mount syntax at index ${index}: ${mountDef}`);
}

/**
 * Parse complete containerData string into structured mount definitions.
 *
 * Supports multiple mount types: primary, directory (m:), file (f:), and component
 * references (0:, c:, cf:). All paths are relative to the component's appdata
 * directory on the host: /apps/fluxCOMPONENT_APPNAME/appdata/
 *
 * @param {string} containerData - Pipe-separated mount definitions
 * @returns {object} - { primary, additional: [], allMounts: [] }
 *
 * @example
 * // Basic usage
 * parseContainerData("/data");                           // Primary mount only
 * parseContainerData("r:/data|m:logs:/var/log");         // With Syncthing + directory
 * parseContainerData("/data|f:config.yaml:/etc/app.yaml"); // With file mount
 * parseContainerData("/app|0:/database");                // Component reference
 *
 * // For comprehensive examples and documentation, see:
 * // - docs/multiple-mounts-api-reference.md
 * // - docs/multiple-mounts-guide.md
 */
function parseContainerData(containerData) {
  if (!containerData || typeof containerData !== 'string') {
    throw new Error('containerData must be a non-empty string');
  }

  const mountDefs = containerData.split('|');
  const parsedMounts = [];

  for (let i = 0; i < mountDefs.length; i += 1) {
    try {
      const parsed = parseMountDefinition(mountDefs[i], i);
      parsedMounts.push(parsed);
    } catch (error) {
      log.error(`Error parsing mount at index ${i}: ${mountDefs[i]}`);
      throw error;
    }
  }

  // Validate no duplicate container paths
  const containerPaths = parsedMounts.map((m) => m.containerPath);
  const duplicates = containerPaths.filter((path, index) => containerPaths.indexOf(path) !== index);
  if (duplicates.length > 0) {
    throw new Error(`Duplicate container paths found: ${duplicates.join(', ')}`);
  }

  // Validate no duplicate subdirs/filenames (for non-component mounts)
  const localSubdirs = parsedMounts
    .filter(isLocalMount)
    .map((m) => m.subdir);
  const duplicateSubdirs = localSubdirs.filter((subdir, index) => localSubdirs.indexOf(subdir) !== index);
  if (duplicateSubdirs.length > 0) {
    throw new Error(`Duplicate subdirectory/filename found: ${duplicateSubdirs.join(', ')}`);
  }

  return {
    primary: parsedMounts[0],
    additional: parsedMounts.slice(1),
    allMounts: parsedMounts,
  };
}

/**
 * Get all subdirectories/files that need to be created for this component.
 * Returns only LOCAL mounts (not component references) that need to be created
 * under the component's appdata directory on the host filesystem.
 *
 * @param {object} parsedMounts - Result from parseContainerData
 * @returns {Array<{name: string, isFile: boolean, containerPath: string}>} Array of paths to create
 *
 * @example
 * const parsed = parseContainerData("/data|m:logs:/var/log|f:config.yaml:/etc/app.yaml");
 * const paths = getRequiredLocalPaths(parsed);
 * // Returns: [
 * //   { name: 'appdata', isFile: false, containerPath: '/data' },
 * //   { name: 'logs', isFile: false, containerPath: '/var/log' },
 * //   { name: 'config.yaml', isFile: true, containerPath: '/etc/app.yaml' }
 * // ]
 * // Note: Component references (0:, c:, cf:) are excluded - they point to OTHER components
 *
 * // For comprehensive examples and documentation, see:
 * // - docs/multiple-mounts-api-reference.md
 */
function getRequiredLocalPaths(parsedMounts) {
  const paths = [];

  // eslint-disable-next-line no-restricted-syntax
  for (const mount of parsedMounts.allMounts) {
    // Only include local mounts (not component references)
    if (isLocalMount(mount)) {
      paths.push({
        name: mount.subdir,
        isFile: mount.isFile,
        containerPath: mount.containerPath,
      });
    }
  }

  return paths;
}

/**
 * Get all flags from primary mount
 * @param {object} parsedMounts - Result from parseContainerData
 * @returns {string[]} Array of flags
 */
function getPrimaryFlags(parsedMounts) {
  return parsedMounts.primary.flags || [];
}

/**
 * Canonical sync-mode classifier for a component's containerData.
 *
 * The mount model permits sync flags (g/r/s) ONLY on the primary mount, so this
 * fully parses the spec and reads the primary mount's flags. It is the single
 * source of truth for "is this component g:/r:/s:", replacing scattered ad-hoc
 * checks: the loose `containerData.includes('g:')` (matches g: even in an invalid
 * non-primary position) and the old substring `hasFlag` (false-positives on a
 * flagless path that happens to contain the flag letter, e.g. '/dogs/data').
 *
 * Returns null for a non-synced component AND for an unparseable/invalid spec, so
 * detection never throws and invalid specs are simply not adopted as synced. Use a
 * separate explicit parse (the install/reconcile path) to surface invalid specs.
 *
 * @param {string} containerData
 * @returns {('g'|'r'|'s'|null)} the primary sync mode, or null
 */
function getComponentSyncMode(containerData) {
  let flags;
  try {
    flags = parseContainerData(containerData).primary.flags || [];
  } catch (e) {
    return null;
  }
  if (flags.includes('g')) return 'g';
  if (flags.includes('r')) return 'r';
  if (flags.includes('s')) return 's';
  return null;
}

/**
 * The subdirectory names a component has declared it does not want replicated.
 *
 * These become .stignore patterns, so every node must compute the same set from the
 * same spec - which is why the answer comes from the parsed mounts and never from
 * what happens to be on this node's disk.
 *
 * Takes mounts already parsed, so a caller holding them does not parse twice and the
 * throw stays where the spec is read. getUnsyncedSubdirs is the form for a caller
 * that holds only the containerData.
 *
 * @param {object} parsedMounts - result of parseContainerData
 * @returns {string[]} subdirectory names, relative to the volume root
 */
function unsyncedSubdirsOf(parsedMounts) {
  return parsedMounts.allMounts
    .filter((mount) => mount.type === MountType.LOCAL_DIRECTORY)
    .map((mount) => mount.subdir);
}

/**
 * The mounts at the top of a component's volume, read from the whole app's
 * specification: the component's own directory, local-directory and file mounts,
 * and each folder and file another component of the app mounts from it.
 *
 * Everything that asks what the top of a volume holds reads this one answer: what
 * replicates, which of its files are file mounts, and which entries nothing names.
 * A folder the component keeps local (`ml:`) is local whichever component mounts it.
 *
 * @param {object} appSpecifications - The app's specification (its own, for an app without components).
 * @param {object} component - The component's specification.
 * @returns {{folders: string[], local: string[], files: string[]}|null} Names relative to
 *   the volume's top, in the specification's order. Null when a containerData of the app
 *   cannot be read.
 */
function volumeMountsOf(appSpecifications, component) {
  const compose = Array.isArray(appSpecifications?.compose) ? appSpecifications.compose : [];
  const found = compose.findIndex((one) => one.name === component.name);
  const components = found < 0 ? [component] : compose;
  const index = Math.max(found, 0);
  const folders = new Set();
  const local = new Set();
  const files = new Set();
  try {
    components.forEach((one, position) => {
      parseContainerData(one.containerData).allMounts.forEach((mount) => {
        if (position === index) {
          if (mount.type === MountType.DIRECTORY) folders.add(mount.subdir);
          if (mount.type === MountType.LOCAL_DIRECTORY) local.add(mount.subdir);
          if (mount.type === MountType.FILE) files.add(mount.subdir);
        } else if (mount.componentIndex === index) {
          if (mount.type === MountType.COMPONENT_DIRECTORY) folders.add(mount.subdir);
          if (mount.type === MountType.COMPONENT_FILE) files.add(mount.subdir);
        }
      });
    });
  } catch (e) {
    return null;
  }
  return { folders: [...folders].filter((name) => !local.has(name)), local: [...local], files: [...files] };
}

/**
 * The same answer for a caller holding only the containerData.
 *
 * Returns [] for an unparseable spec rather than throwing: the callers are the
 * .stignore writers, and refusing to write ignores is worse than writing the base
 * set. An invalid spec is surfaced by the install path, which parses explicitly.
 *
 * @param {string} containerData
 * @returns {string[]} subdirectory names, relative to the volume root
 */
function getUnsyncedSubdirs(containerData) {
  try {
    return unsyncedSubdirsOf(parseContainerData(containerData));
  } catch (e) {
    return [];
  }
}

/** True iff the component's primary mount is a g: (masterSlave) sync mount. */
function isGComponent(containerData) {
  return getComponentSyncMode(containerData) === 'g';
}

/**
 * The components of an app whose start the primary election decides: every g:
 * component, in compose order, as `<component>_<app>` (the app name for a v1-3
 * app). Empty when it has none. The election decides the app, and its primary
 * runs all of them.
 * @param {object} appSpec - Installed app specification, decrypted.
 * @returns {string[]}
 */
function gComponentIdentifiers(appSpec) {
  if (!appSpec) return [];
  if (appSpec.version <= 3) return isGComponent(appSpec.containerData) ? [appSpec.name] : [];
  return (appSpec.compose || [])
    .filter((comp) => isGComponent(comp.containerData))
    .map((comp) => `${comp.name}_${appSpec.name}`);
}

/**
 * Every component of an app, in compose order, as `<component>_<app>` (the app name for a
 * v1-3 app).
 * @param {object} appSpec - Installed app specification, decrypted.
 * @returns {string[]}
 */
function componentIdentifiers(appSpec) {
  if (!appSpec) return [];
  if (appSpec.version <= 3) return [appSpec.name];
  return (appSpec.compose || []).map((comp) => `${comp.name}_${appSpec.name}`);
}

/**
 * The components of an app whose data is synced (g:/r:/s:), in compose order, as
 * `<component>_<app>` (the app name for a v1-3 app). Empty when it has none.
 * @param {object} appSpec - Installed app specification, decrypted.
 * @returns {string[]}
 */
function syncedComponentIdentifiers(appSpec) {
  if (!appSpec) return [];
  if (appSpec.version <= 3) return isSyncedComponent(appSpec.containerData) ? [appSpec.name] : [];
  return (appSpec.compose || [])
    .filter((comp) => isSyncedComponent(comp.containerData))
    .map((comp) => `${comp.name}_${appSpec.name}`);
}

/**
 * An app's anchor: its first g: component, or null when it has none.
 *
 * A FluxOS release that predates electing every g: component knows only this
 * one, and asks a peer whether it holds the app by asking about it - so a node
 * holding any g: component of the app reports holding the anchor
 * (appQueryService.heldComponents).
 * @param {object} appSpec - Installed app specification, decrypted.
 * @returns {string|null}
 */
function anchorComponentIdentifier(appSpec) {
  return gComponentIdentifiers(appSpec)[0] ?? null;
}

/** True iff the component's primary mount is any sync mount (g:/r:/s:). */
function isSyncedComponent(containerData) {
  return getComponentSyncMode(containerData) !== null;
}

/**
 * Check if containerData has a specific sync flag on its primary mount.
 * @param {string} containerData - Original containerData string
 * @param {string} flag - Flag to check (r, g, s)
 * @returns {boolean}
 */
function hasFlag(containerData, flag) {
  try {
    return (parseContainerData(containerData).primary.flags || []).includes(flag);
  } catch (e) {
    return false;
  }
}

module.exports = {
  MountType,
  parseContainerData,
  parseMountDefinition,
  getRequiredLocalPaths,
  getUnsyncedSubdirs,
  unsyncedSubdirsOf,
  volumeMountsOf,
  isLocalMount,
  getPrimaryFlags,
  hasFlag,
  getComponentSyncMode,
  isGComponent,
  gComponentIdentifiers,
  componentIdentifiers,
  syncedComponentIdentifiers,
  anchorComponentIdentifier,
  isSyncedComponent,
  validateMountPath,
  validateSubdirOrFilename,
};
