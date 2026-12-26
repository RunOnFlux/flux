const path = require('node:path');
const config = require('config');
const serviceHelper = require('../serviceHelper');
const { FILE_MOUNTS_FOLDER } = require('./volumeReservedNames');

/**
 * Where an app's file mounts are kept in its volume.
 *
 * A file mount (`f:<name>:<path>`) is one file. Every node holding the app has to
 * keep it at the same path, since that path is what syncthing replicates, so where
 * it is kept follows the network's floor and not this node's own release:
 *
 * - below fileMountsInFolderFrom a node on an earlier release may hold the app,
 *   and it reads the file of that name at the volume root. The root file is the
 *   mount, and the copy in the file-mounts folder is the same file under a second
 *   name;
 * - from fileMountsInFolderFrom every holder keeps it in the file-mounts folder.
 *   The folder's file is the mount, and the name at the volume root is a second
 *   name for it, there for a container created to bind that name.
 */

/**
 * Whether the file-mounts folder holds the app's file mounts on every node that
 * can hold the app.
 * @returns {boolean}
 */
function keptInFolder() {
  return serviceHelper.semverAtLeast(config.minimumFluxOSAllowedVersion, config.fileMountsInFolderFrom);
}

/**
 * A file mount's path in the file-mounts folder, relative to the volume root.
 * @param {string} name The mount's file name.
 * @returns {string}
 */
function folderRelative(name) {
  return path.posix.join(FILE_MOUNTS_FOLDER, name);
}

module.exports = {
  keptInFolder,
  folderRelative,
};
