// File Query Service - Query functions for app file and folder operations
const fs = require('fs').promises;
const messageHelper = require('../messageHelper');
const verificationHelper = require('../verificationHelper');
const IOUtils = require('../IOUtils');
const log = require('../../lib/log');
const pathSecurity = require('../utils/pathSecurity');
const { isReservedName, reachesReservedName } = require('../appSystem/volumeReservedNames');
const fileMounts = require('../appSystem/fileMounts');
const { isRequestRefusal } = require('../appSystem/requestRefusal');
const { Privilege, authOf } = require('../utils/privileges');

/**
 * To get apps folder contents.
 * @param {object} req Request.
 * @param {object} res Response.
 */
async function getAppsFolder(req, res) {
  let opened = null;
  try {
    let { appname } = req.params;
    appname = appname || req.query.appname || '';
    const authorized = await verificationHelper.verifyPrivilege(Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: appname });
    if (authorized) {
      let { folder } = req.params;
      folder = folder || req.query.folder || '';
      let { component } = req.params;
      component = component || req.query.component || '';
      if (!appname || !component) {
        throw new Error('appname and component parameters are mandatory');
      }
      let filepath;
      const { mounts } = await IOUtils.getVolumeInfo(appname, component, 'B', 'mount', 0);
      if (mounts.length > 0) {
        // Browse at appid level to show appdata and all other mount points
        // Sanitize folder path to prevent directory traversal attacks
        filepath = pathSecurity.sanitizePath(folder, mounts[0].mount);
        // Verify resolved path stays within the allowed base directory
        const realPath = await pathSecurity.verifyRealPathOfExistingPath(filepath, mounts[0].mount);
        // Inside the volume is not the same as the owner's. The filter below hides
        // these from the root listing; this is what makes asking for one by name get
        // the same answer, which is the answer every write path already gives.
        if (await reachesReservedName(realPath, mounts[0].mount)) {
          throw new Error('Folder is not accessible');
        }
      } else {
        throw new Error('Application volume not found');
      }
      // The app goes on changing its volume after the checks above, so the folder
      // is opened, judged by where it really is, and read through its descriptor.
      opened = await pathSecurity.openDirectoryIn(filepath, mounts[0].mount);
      if (await reachesReservedName(opened.real, mounts[0].mount)) {
        throw new Error('Folder is not accessible');
      }
      const listed = await fs.readdir(opened.entries);

      // The browser opens at the volume root so an app with several mounts
      // shows them all, and that root also holds things that are not the
      // owner's: syncthing's control files, the filesystem's recovery
      // directory, and what an interrupted file operation left for the boot
      // sweep. They are implementation detail, they cannot be written through
      // any endpoint, and a listing that offers them invites an operation that
      // will only be refused.
      const atRoot = opened.real === await pathSecurity.verifyRealPath(mounts[0].mount, mounts[0].mount);
      // A file mount is listed where it is kept, in the file-mounts folder, and
      // not again under the second name it has at the root.
      const secondNames = atRoot ? new Set(await fileMounts.secondNames(mounts[0].mount)) : null;
      const files = atRoot ? listed.filter((name) => !isReservedName(name) && !secondNames.has(name)) : listed;

      const filesWithDetails = [];
      // eslint-disable-next-line no-restricted-syntax
      for (const file of files) {
        // lstat, so an entry describes ITSELF. An application can put a link in
        // its own volume pointing anywhere on the node, and stat would answer
        // with the size and type of whatever it names. It also decides whether
        // this descends: a linked directory is not a directory here, so the size
        // walk below is never sent through one. See the rule at the top of
        // appSystem/fileSystemManager.
        // eslint-disable-next-line no-await-in-loop
        const fileStats = await fs.lstat(`${opened.entries}/${file}`);
        const isDirectory = fileStats.isDirectory();
        const isFile = fileStats.isFile();
        const isSymbolicLink = fileStats.isSymbolicLink();
        let fileFolderSize = fileStats.size;
        if (isDirectory) {
          // eslint-disable-next-line no-await-in-loop
          fileFolderSize = await IOUtils.getFolderSize(`${opened.entries}/${file}`);
        }
        const detailedFile = {
          name: file,
          size: fileFolderSize, // bytes
          isDirectory,
          isFile,
          isSymbolicLink,
          createdAt: fileStats.birthtime,
          modifiedAt: fileStats.mtime,
        };
        filesWithDetails.push(detailedFile);
      }
      const resultsResponse = messageHelper.createDataMessage(filesWithDetails);
      res.json(resultsResponse);
    } else {
      const errMessage = messageHelper.errUnauthorizedMessage();
      res.json(errMessage);
    }
  } catch (error) {
    if (!isRequestRefusal(error)) log.error(error);
    const errMessage = messageHelper.createErrorMessage(error.message, error.name, error.code);
    res.json(errMessage);
  } finally {
    if (opened) await opened.handle.close().catch(() => {});
  }
}

module.exports = {
  getAppsFolder,
};
