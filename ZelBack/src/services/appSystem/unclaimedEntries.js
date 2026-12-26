const fs = require('node:fs/promises');
const path = require('node:path');
const log = require('../../lib/log');
const mountParser = require('../utils/mountParser');
const fluxEventBus = require('../utils/fluxEventBus');
const volumeTopLevel = require('./volumeTopLevel');
const {
  FILE_MOUNTS_FOLDER, SYNCTHING_INTERNAL_NAMES, isReservedName,
} = require('./volumeReservedNames');

/**
 * The entries at the top of a component's volume that nothing names.
 *
 * The top of a volume holds the node's own entries and one entry for each mount
 * the app's specification gives the component: its own mounts, and the folders and
 * files other components of the app mount from it. An entry of any other name -
 * a mount a specification no longer has, something put there under an earlier
 * release - is moved into `backup/unclaimed`, as it is: the owner reaches it there
 * through the file API, it is kept out of replication with the rest of `backup`,
 * and nothing of it is deleted.
 *
 * The move is a file operation like any other, run in the volume's own container,
 * so a link among those entries or at `backup` leads nowhere on the node.
 */

// Where the entries go, relative to the volume's top.
const UNCLAIMED_FOLDER = path.posix.join('backup', 'unclaimed');

const { MountType } = mountParser;

/**
 * The names the app's specification gives the top of a component's volume.
 * @param {object} appSpecifications The app's specification.
 * @param {object} component The component's specification (the app's own, for an app without components).
 * @returns {Set<string>|null} Null when a containerData of the app cannot be read.
 */
function namesTheSpecificationGives(appSpecifications, component) {
  const components = Array.isArray(appSpecifications?.compose) ? appSpecifications.compose : [component];
  const index = components.findIndex((one) => one.name === component.name);
  const names = new Set(['appdata']);
  const give = (mount) => {
    names.add(mount.subdir);
    if (mount.isFile) names.add(FILE_MOUNTS_FOLDER);
  };
  try {
    components.forEach((one, position) => {
      const { allMounts } = mountParser.parseContainerData(one.containerData);
      allMounts.forEach((mount) => {
        const own = position === index
          && [MountType.DIRECTORY, MountType.LOCAL_DIRECTORY, MountType.FILE].includes(mount.type);
        const fromHere = mount.componentIndex === index
          && [MountType.COMPONENT_DIRECTORY, MountType.COMPONENT_FILE].includes(mount.type);
        if (own || fromHere) give(mount);
      });
    });
  } catch (error) {
    return null;
  }
  return names;
}

/**
 * Whether an entry at the top of a volume is the node's, the filesystem's or
 * syncthing's, whatever the specification says.
 * @param {string} name
 * @returns {boolean}
 */
function isKeptByTheNode(name) {
  return volumeTopLevel.NODE_FOLDERS.includes(name) || SYNCTHING_INTERNAL_NAMES.includes(name) || isReservedName(name);
}

/**
 * The entries at the top of a mounted volume that nothing names.
 * @param {string} mount Where the volume is mounted.
 * @param {object} appSpecifications The app's specification.
 * @param {object} component The component's specification.
 * @returns {Promise<string[]>} Empty when the specification cannot be read.
 */
async function unclaimedIn(mount, appSpecifications, component) {
  const named = namesTheSpecificationGives(appSpecifications, component);
  if (!named) return [];
  const entries = await fs.readdir(mount);
  return entries.filter((name) => !named.has(name) && !isKeptByTheNode(name)).sort();
}

/**
 * A name free in a folder: the entry's own, or the first of `<name>.1`,
 * `<name>.2`, ... that nothing there has.
 * @param {Set<string>} taken The names the folder holds; the chosen one is added.
 * @param {string} name
 * @returns {string}
 */
function freeName(taken, name) {
  let chosen = name;
  for (let n = 1; taken.has(chosen); n += 1) chosen = `${name}.${n}`;
  taken.add(chosen);
  return chosen;
}

/**
 * Moves every entry at the top of a component's mounted volume that nothing names
 * into `backup/unclaimed`. An entry that cannot be moved now is left where it is
 * and moved by a later call.
 * @param {object} appSpecifications The app's specification.
 * @param {object} component The component's specification.
 * @param {string} identifier The component's identifier (comp_app) or the app's name.
 * @param {string} mount Where the volume is mounted.
 * @returns {Promise<string[]>} The entries moved.
 */
async function moveUnclaimed(appSpecifications, component, identifier, mount) {
  const unclaimed = await unclaimedIn(mount, appSpecifications, component);
  if (!unclaimed.length) return [];

  // eslint-disable-next-line global-require
  const { sessionForMountedVolume } = require('./volumeSession');
  // eslint-disable-next-line global-require
  const executor = require('./volumeExecutor');
  const session = sessionForMountedVolume({ target: mount, availableBytes: 0 });
  const taken = new Set(await fs.readdir(path.join(mount, UNCLAIMED_FOLDER)).catch(() => []));
  const moved = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const name of unclaimed) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const source = await session.resolve(name, { allowFileMountsFolder: true });
      // eslint-disable-next-line no-await-in-loop
      const destination = await session.resolve(path.posix.join(UNCLAIMED_FOLDER, freeName(taken, name)));
      // eslint-disable-next-line no-await-in-loop
      await volumeTopLevel.withTopLevelOpen(mount, () => executor.run(session, [], {
        publish: { source, destination }, noReplace: true, parents: true, status: 'Moving...',
      }));
      moved.push(name);
    } catch (error) {
      log.warn(`unclaimedEntries - ${name} at the top of ${identifier}'s volume stays for now: ${error.message}`);
    }
  }
  if (moved.length) {
    log.info(`unclaimedEntries - moved ${moved.join(', ')} from the top of ${identifier}'s volume into ${UNCLAIMED_FOLDER}`);
    fluxEventBus.publish('volume:unclaimedMoved', { identifier, names: moved });
  }
  return moved;
}

module.exports = {
  UNCLAIMED_FOLDER,
  namesTheSpecificationGives,
  unclaimedIn,
  moveUnclaimed,
};
