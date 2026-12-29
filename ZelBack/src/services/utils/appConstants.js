const config = require('config');
const fs = require('fs');
const path = require('path');

/**
 * A path with its symlinks resolved, as the kernel names it in the mount
 * table. Below the deepest ancestor that exists, the path is kept as written.
 * @param {string} target Path to resolve.
 * @returns {string} Absolute path.
 */
function resolvedPath(target) {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    const parent = path.dirname(absolute);
    if (error.code !== 'ENOENT' || parent === absolute) return absolute;
    return path.join(resolvedPath(parent), path.basename(absolute));
  }
}

// Directory paths
const fluxDirPath = process.env.FLUXOS_PATH || path.join(process.env.HOME, 'zelflux');
// Resolved: every app volume is mounted under it, and the mount table names a
// mount point by its real path.
const appsFolderPath = resolvedPath(process.env.FLUX_APPS_FOLDER || path.join(fluxDirPath, 'ZelApps'));
const appsFolder = path.join(appsFolderPath, '/');
// Backing FLUXFSVOL images live here when the host volume is the root
// filesystem (the directory ships with the repo - see appvolumes/.gitkeep).
const appVolumesPath = path.join(fluxDirPath, 'appvolumes');
// The path used to be assembled by string concatenation without a separator,
// landing images in a glued '<fluxDir>appvolumes' sibling directory (e.g.
// ~/zelfluxappvolumes). Volumes created by older FluxOS still live there, so
// discovery must keep checking it.
const legacyAppVolumesPath = `${fluxDirPath}appvolumes`;
// Where the smaller volume a shrink copies into is mounted while it is filled: outside the apps
// folder, so nothing that finds an app's volume by its mount point finds this one.
const volumeShrinkPath = path.join(fluxDirPath, 'volumeshrink');
// Where a volume is mounted to be looked at before it is mounted in place: outside the apps folder,
// so syncthing has no folder there.
const volumeLookPath = path.join(fluxDirPath, 'volumelook');

// Database collections - Daemon
const scannedHeightCollection = config.database.daemon.collections.scannedHeight;
const appsHashesCollection = config.database.daemon.collections.appsHashes;

// Database collections - Local apps
const localAppsInformation = config.database.appslocal.collections.appsInformation;

// Database collections - Global apps
const globalAppsMessages = config.database.appsglobal.collections.appsMessages;
const globalAppsInformation = config.database.appsglobal.collections.appsInformation;
const globalAppsTempMessages = config.database.appsglobal.collections.appsTemporaryMessages;
const globalAppsLocations = config.database.appsglobal.collections.appsLocations;
const globalAppsInstallingLocations = config.database.appsglobal.collections.appsInstallingLocations;
const globalAppStateEvents = config.database.appsglobal.collections.appStateEvents;
const globalAppsInstallingErrorsLocations = config.database.appsglobal.collections.appsInstallingErrorsLocations;
const globalAppsInstallingErrorsBroadcasts = config.database.appsglobal.collections.appsInstallingErrorsBroadcasts;

// App / component name validation regexes.
// v8+ app names allow internal hyphens; v<=7 app names and all component names are strictly alphanumeric.
const APP_NAME_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;
const APP_NAME_REGEX_LEGACY = /^[a-zA-Z0-9]+$/;

// The largest an app specification may be, in any version: a name and a
// component name of up to 63 characters (an FQDN label, RFC 1035), and up to
// 10 components.
const MAX_APP_NAME_LENGTH = 63;
const MAX_COMPONENT_NAME_LENGTH = 63;
const MAX_APP_COMPONENTS = 10;
// The longest v8 `enterprise` string: the base64 of an RSA-wrapped AES key
// (256 bytes), a nonce (12), the AES-GCM ciphertext of the largest contacts and
// compose the validator allows, and a tag (16).
const MAX_ENTERPRISE_LENGTH = 2646396;

// The longest install error a node tells the network, or stores from it, in characters.
const INSTALL_ERROR_MAX_LENGTH = 1000;

// Mount options for an app's FLUXFSVOL. An app volume holds data its owner
// writes, so nothing stored there should be able to confer privilege on
// whatever reads it back.
//
// `nosuid` makes any setuid/setgid bit on the volume inert. It does NOT prevent
// execution - an app that downloads and runs a binary from its own volume is
// unaffected - it only stops that binary switching to another user. Legitimate
// setuid binaries live in the container image, not in appdata.
//
// `nodev` stops a device node on the volume being honoured; an app that needs
// device access gets it from docker's device mapping.
//
// This belongs at the mount rather than in any one caller because there is more
// than one way for such a file to arrive: unpacking a user-supplied archive is
// the obvious one, but a copy preserves the bits too. A bind mount inherits its
// source's options, so a volume handed to a container carries them as well.
const APP_VOLUME_MOUNT_OPTIONS = 'loop,nosuid,nodev';

// Supported architectures
const supportedArchitectures = ['amd64', 'arm64'];

// Enterprise required architectures (Arcane nodes are amd64-only)
const enterpriseRequiredArchitectures = ['amd64'];

// Environment flags
const isArcane = Boolean(process.env.FLUXOS_PATH);

// Apps that might be using old gateway IP assignment
const appsThatMightBeUsingOldGatewayIpAssignment = [
  'HNSDoH', 'dane', 'fdm', 'Jetpack2', 'fdmdedicated',
  'isokosse', 'ChainBraryDApp', 'health', 'ethercalc',
];

// Default node specifications
const defaultNodeSpecs = {
  cpuCores: 0,
  ram: 0,
  ssdStorage: 0,
};

// Expiry / TTL constants (milliseconds).
//
// The three stamped onto records live in config as seconds, so the harness can
// compress them the way it compresses every other cadence; the literal after
// `??` is the production default and is what a node runs when the key is absent.
// They lived here as bare literals from the day expiry moved per-document: the
// config keys were wired to the collection-level TTL indexes that scheme
// replaced, so when those indexes were dropped the keys were left reading
// nothing, and a later unused-variable sweep removed the last binding to them.
// Reading config here cannot reintroduce the cycle those literals were moved to
// break - that was messageVerifier -> registryManager -> messageStore ->
// messageVerifier, entirely between services, and `config` is a leaf this file
// already requires for the collection names above.
const GOSSIP_VALIDITY_MS = 5 * 60 * 1000;
const RUNNING_EXPIRY_MS = (config.fluxapps.locationTtlS ?? 7500) * 1000;
// How long before its own location record of an app lapses a node gives the app up.
const LAPSE_MARGIN_MS = (config.fluxapps.lapseMarginS ?? 15) * 1000;
const INSTALLING_EXPIRY_MS = (config.fluxapps.installingTtlS ?? 900) * 1000;
const INSTALLING_ERRORS_EXPIRY_MS = (config.fluxapps.installErrorTtlS ?? 86400) * 1000;
// The grace a node gets after announcing its own shutdown, before peers treat
// its locations as gone. Config-driven like the three above, and for the same
// reason they are: a harness that compresses RUNNING_EXPIRY_MS and cannot
// compress this one inverts the pair. The `||` in appStartupManager's
// locationsExpired then fires on the running expiry first and this window
// becomes unreachable - a clean shutdown gets no grace at all, which is the
// opposite of what it is for.
//
// NOT compressible by the same ratio as RUNNING_EXPIRY_MS, though. What that
// one is coupled to is the announce interval, which is a compressed clock; what
// THIS one is measured across is a node boot, and a boot is real work the
// harness does not compress - see installingTtlS above for the same argument.
// Bound it by what it must outlive, not by a factor.
const ABSENCE_GRACE_MS = (config.fluxapps.absenceGraceS ?? 420) * 1000;
const EVICTED_EXPIRY_MS = RUNNING_EXPIRY_MS;

/**
 * How often a node announces the apps it is running.
 *
 * Derived, not configured: a node gives an app up LAPSE_MARGIN_MS before its own
 * location record of it lapses, and every announcement renews that record. Two
 * announcements, with ANNOUNCE_SLACK, fit inside the record's life less the margin,
 * so a node that misses one announcement renews the record before it gives the app
 * up. Production: 7500 s and 15 s -> 3592 s; the harness: 63 s and 2 s -> 29 s.
 */
const ANNOUNCES_PER_EXPIRY = 2;
const ANNOUNCE_SLACK = 0.04;
const ANNOUNCE_INTERVAL_MS = Math.floor(
  ((RUNNING_EXPIRY_MS - LAPSE_MARGIN_MS) * (1 - ANNOUNCE_SLACK)) / ANNOUNCES_PER_EXPIRY / 1000,
) * 1000;

// How many blocks after the chain moves a node its location rows wait for its
// signed move before they are evicted: 20 minutes at 30 s a block.
const ADDRESS_MOVE_GRACE_BLOCKS = 40;

// How long rows at an address the chain has not listed wait on a signed move to
// it. A node can sign such a move to any address, so the wait ends.
const ADDRESS_MOVE_WAIT_MS = config.fluxapps.addressMoveWaitMs ?? 1200000;

// Hash sync constants (blocks, at 30s per block)
const HASH_EXPIRY_BLOCKS = 1051200; // ~1 year — permanently flag unresolvable hashes
const HASH_RETRY_BACKOFF = [0, 100, 500, 2500, 12500, 50000, 100000]; // ~0, 50min, 4h, 21h, 4d, 17d, 35d

module.exports = {
  // Paths
  resolvedPath,
  fluxDirPath,
  appsFolderPath,
  appsFolder,
  appVolumesPath,
  legacyAppVolumesPath,
  volumeShrinkPath,
  volumeLookPath,

  // Database collections
  scannedHeightCollection,
  appsHashesCollection,
  localAppsInformation,
  globalAppsMessages,
  globalAppsInformation,
  globalAppsTempMessages,
  globalAppsLocations,
  globalAppsInstallingLocations,
  globalAppStateEvents,
  globalAppsInstallingErrorsLocations,
  globalAppsInstallingErrorsBroadcasts,

  // Validation regexes
  APP_NAME_REGEX,
  APP_NAME_REGEX_LEGACY,

  // Specification limits
  MAX_APP_NAME_LENGTH,
  MAX_COMPONENT_NAME_LENGTH,
  MAX_APP_COMPONENTS,
  MAX_ENTERPRISE_LENGTH,
  INSTALL_ERROR_MAX_LENGTH,

  // Volumes
  APP_VOLUME_MOUNT_OPTIONS,

  // Configuration
  supportedArchitectures,
  enterpriseRequiredArchitectures,
  isArcane,
  appsThatMightBeUsingOldGatewayIpAssignment,
  defaultNodeSpecs,

  // Expiry / TTL
  GOSSIP_VALIDITY_MS,
  RUNNING_EXPIRY_MS,
  ANNOUNCE_INTERVAL_MS,
  LAPSE_MARGIN_MS,
  ADDRESS_MOVE_GRACE_BLOCKS,
  ADDRESS_MOVE_WAIT_MS,
  INSTALLING_EXPIRY_MS,
  INSTALLING_ERRORS_EXPIRY_MS,
  ABSENCE_GRACE_MS,
  EVICTED_EXPIRY_MS,

  // Hash sync
  HASH_EXPIRY_BLOCKS,
  HASH_RETRY_BACKOFF,
};
