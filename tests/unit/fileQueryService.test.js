const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('fs').promises;
const path = require('path');
const fileQueryService = require('../../ZelBack/src/services/appQuery/fileQueryService');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const messageHelper = require('../../ZelBack/src/services/messageHelper');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');
const IOUtils = require('../../ZelBack/src/services/IOUtils');
const pathSecurity = require('../../ZelBack/src/services/utils/pathSecurity');
const log = require('../../ZelBack/src/lib/log');

describe('fileQueryService tests', () => {
  afterEach(() => {
    sinon.restore();
  });

  // The folder a request names is opened and judged by where it really is, and read
  // through its descriptor. Here it opens as itself, where its path resolves to.
  beforeEach(() => {
    sinon.stub(pathSecurity, 'openDirectoryIn').callsFake(async (dir) => ({
      handle: { close: async () => {} },
      entries: dir,
      real: await pathSecurity.verifyRealPath(dir, dir),
    }));
  });

  describe('getAppsFolder tests', () => {
    // The volume root holds things that are not the owner's, and the listing filters
    // them out of what it OFFERS. That says nothing about what an owner may ask for by
    // name, and the two are different questions: an operation's scratch directory is
    // FluxOS's working state, it carries a fixed name every owner can guess, and
    // reading it walks or archives whatever a live operation happens to be holding.
    // Every write path already refuses it; these make the reads agree.
    describe('a path that names something other than the owner data', () => {
      const MOUNT = '/mnt/appvolumes/TestApp_Component1';

      const askFor = async (folder, { resolvesTo } = {}) => {
        const res = { json: sinon.stub() };
        sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
        sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [{ mount: MOUNT }] });
        sinon.stub(messageHelper, 'createErrorMessage').returns({ status: 'error' });
        // realpath answers for the base and for the target; the target's answer is what
        // a symlink would make it, which is the case a name check alone cannot see.
        const realpath = sinon.stub(fs, 'realpath');
        realpath.withArgs(MOUNT).resolves(MOUNT);
        realpath.resolves(resolvesTo || `${MOUNT}/${folder}`);
        sinon.stub(fs, 'readdir').resolves(['should-not-be-listed']);
        sinon.stub(fs, 'lstat').resolves({
          isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, size: 1, birthtime: new Date(), mtime: new Date(),
        });
        await fileQueryService.getAppsFolder({ params: { appname: 'TestApp', component: 'Component1' }, query: { folder } }, res);
        return res.json.firstCall.args[0];
      };

      it('refuses the staging directory asked for by name', async () => {
        const answer = await askFor('.flux-op');

        expect(answer.status, 'the scratch directory was listed to its owner').to.equal('error');
      });

      it('refuses a name of the owner own that resolves into it', async () => {
        const answer = await askFor('mine', { resolvesTo: `${MOUNT}/.flux-op/3f2504e0-4f89-11d3-9a0c-0305e82c3301` });

        expect(answer.status, 'a link named nothing reserved arrived in the same place').to.equal('error');
      });

      // The canary: the same call shape, on a directory that IS the owner's, has to
      // still work - otherwise the two above pass on a listing that refuses everything.
      it('still lists a directory that belongs to the owner', async () => {
        const answer = await askFor('appdata');

        expect(answer.status, 'the guard refused the owner own data').to.not.equal('error');
      });
    });

    it('should return folder contents when authorized', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      sinon.stub(fs, 'readdir').resolves(['file1.txt', 'file2.txt', 'folder1']);

      const lstatStub = sinon.stub(fs, 'lstat');
      lstatStub.withArgs('/mnt/appvolumes/TestApp_Component1/file1.txt').resolves({
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 1024,
        birthtime: new Date('2024-01-01'),
        mtime: new Date('2024-01-02'),
      });
      lstatStub.withArgs('/mnt/appvolumes/TestApp_Component1/file2.txt').resolves({
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 2048,
        birthtime: new Date('2024-01-01'),
        mtime: new Date('2024-01-02'),
      });
      lstatStub.withArgs('/mnt/appvolumes/TestApp_Component1/folder1').resolves({
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
        size: 4096,
        birthtime: new Date('2024-01-01'),
        mtime: new Date('2024-01-02'),
      });

      sinon.stub(IOUtils, 'getFolderSize').resolves(10240);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));
      // eslint-disable-next-line global-require
      sinon.stub(require('../../ZelBack/src/services/appSystem/fileMounts'), 'secondNames').resolves([]);

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data).to.be.an('array');
      expect(response.data.length).to.equal(3);
      expect(response.data[0].name).to.equal('file1.txt');
      expect(response.data[0].isFile).to.be.true;
      expect(response.data[2].name).to.equal('folder1');
      expect(response.data[2].isDirectory).to.be.true;
      expect(response.data[2].size).to.equal(10240);
    });

    it('hides what the volume root holds that is not the application\'s', async () => {
      // The browser opens at the root so an app with several mounts shows them
      // all. That root also holds syncthing's control files, the filesystem's
      // recovery directory and what an interrupted operation left for the boot
      // sweep - none of them the owner's, and none of them writable through any
      // endpoint, so offering them invites an operation that is only refused.
      const mount = '/mnt/appvolumes/TestApp_Component1';
      const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
      const req = { params: { appname: 'TestApp', component: 'Component1' }, query: {} };
      const res = { json: sinon.stub() };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [{ mount }] });
      sinon.stub(fs, 'readdir').resolves([
        'appdata', 'backup', '.flux-op-backups',
        '.stfolder', '.stignore', 'lost+found',
        '.flux-op', `.flux-op-${id}`,
      ]);
      sinon.stub(fs, 'lstat').resolves({
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 1,
        birthtime: new Date('2024-01-01'),
        mtime: new Date('2024-01-02'),
      });
      sinon.stub(IOUtils, 'getFolderSize').resolves(0);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      const listed = res.json.firstCall.args[0].data.map((entry) => entry.name);
      // backup holds the owner's own archives, and a folder merely resembling
      // an artefact is a name they are entitled to choose. The staging directory
      // is hidden as one exact name; the `.flux-op-<id>` beside it is what an
      // earlier release left and is hidden until the sweep takes it.
      expect(listed).to.deep.equal(['appdata', 'backup', '.flux-op-backups']);
    });

    it('lists a file mount where it is kept, in its folder, and not under its second name at the root', async () => {
      const mount = '/mnt/appvolumes/TestApp_Component1';
      const req = { params: { appname: 'TestApp', component: 'Component1' }, query: {} };
      const res = { json: sinon.stub() };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [{ mount }] });
      sinon.stub(fs, 'readdir').resolves(['appdata', 'file-mounts', 'settings.json', 'mods']);
      sinon.stub(fs, 'lstat').resolves({
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
        size: 1,
        birthtime: new Date('2024-01-01'),
        mtime: new Date('2024-01-02'),
      });
      sinon.stub(IOUtils, 'getFolderSize').resolves(0);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));
      // eslint-disable-next-line global-require
      const secondNames = sinon.stub(require('../../ZelBack/src/services/appSystem/fileMounts'), 'secondNames').resolves(['settings.json']);

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnceWithExactly(secondNames, mount);
      expect(res.json.firstCall.args[0].data.map((entry) => entry.name)).to.deep.equal(['appdata', 'file-mounts', 'mods']);
    });

    it('hides them at the root only, not inside the application\'s own data', async () => {
      const mount = '/mnt/appvolumes/TestApp_Component1';
      const req = {
        params: { appname: 'TestApp', component: 'Component1', folder: 'appdata' },
        query: {},
      };
      const res = { json: sinon.stub() };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [{ mount }] });
      sinon.stub(fs, 'readdir').resolves(['.stignore', 'notes.txt']);
      sinon.stub(fs, 'lstat').resolves({
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 1,
        birthtime: new Date('2024-01-01'),
        mtime: new Date('2024-01-02'),
      });
      sinon.stub(IOUtils, 'getFolderSize').resolves(0);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      const listed = res.json.firstCall.args[0].data.map((entry) => entry.name);
      expect(listed).to.deep.equal(['.stignore', 'notes.txt']);
    });

    it('should reject unauthorized request', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
      sinon.stub(messageHelper, 'errUnauthorizedMessage').returns({ status: 'error', data: { code: 401 } });

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].data.code).to.equal(401);
    });

    it('should throw error if appname not specified', async () => {
      const req = {
        params: { component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(messageHelper, 'createErrorMessage').returns({ status: 'error' });

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('should throw error if component not specified', async () => {
      const req = {
        params: { appname: 'TestApp' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(messageHelper, 'createErrorMessage').returns({ status: 'error' });

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('should throw error if volume not found', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [] });
      sinon.stub(messageHelper, 'createErrorMessage').returns({ status: 'error' });

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    it('should use query parameters if params not provided', async () => {
      const req = {
        params: {},
        query: { appname: 'TestApp', component: 'Component1', folder: 'subfolder' },
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      const volumeStub = sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      sinon.stub(fs, 'readdir').resolves([]);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledWith(volumeStub, 'TestApp', 'Component1', 'B', 'mount', 0);
      sinon.assert.calledOnce(res.json);
    });

    it('should handle subfolder path correctly', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1', folder: 'data/logs' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      const readdirStub = sinon.stub(fs, 'readdir').resolves([]);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledWith(readdirStub, '/mnt/appvolumes/TestApp_Component1/data/logs');
    });

    it('should include file details', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      const birthtime = new Date('2024-01-01T00:00:00Z');
      const mtime = new Date('2024-01-02T00:00:00Z');

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      sinon.stub(fs, 'readdir').resolves(['test.txt']);
      sinon.stub(fs, 'lstat').resolves({
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 1024,
        birthtime,
        mtime,
      });
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data[0]).to.have.property('name', 'test.txt');
      expect(response.data[0]).to.have.property('size', 1024);
      expect(response.data[0]).to.have.property('isFile', true);
      expect(response.data[0]).to.have.property('isDirectory', false);
      expect(response.data[0]).to.have.property('isSymbolicLink', false);
      expect(response.data[0]).to.have.property('createdAt');
      expect(response.data[0]).to.have.property('modifiedAt');
    });

    it('should handle symbolic links', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      sinon.stub(fs, 'readdir').resolves(['link.txt']);
      // Keyed on the path: the volume root is lstat'd too, by the containment
      // check, and it is a directory rather than one of the entries.
      const entryStats = {
        isDirectory: () => false,
        isFile: () => false,
        isSymbolicLink: () => true,
        size: 512,
        birthtime: new Date(),
        mtime: new Date(),
      };
      sinon.stub(fs, 'lstat').callsFake(async (target) => (target === '/mnt/appvolumes/TestApp_Component1'
        ? { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
        : entryStats));
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data[0].isSymbolicLink).to.be.true;
    });

    it('should calculate folder size for directories', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      sinon.stub(fs, 'readdir').resolves(['bigfolder']);
      sinon.stub(fs, 'lstat').resolves({
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
        size: 4096,
        birthtime: new Date(),
        mtime: new Date(),
      });
      const folderSizeStub = sinon.stub(IOUtils, 'getFolderSize').resolves(104857600);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(folderSizeStub);
      const response = res.json.firstCall.args[0];
      expect(response.data[0].size).to.equal(104857600);
    });

    it('should handle empty folders', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      sinon.stub(fs, 'readdir').resolves([]);
      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data).to.be.an('array');
      expect(response.data.length).to.equal(0);
    });

    it('should handle filesystem errors', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      sinon.stub(fs, 'readdir').rejects(new Error('Permission denied'));
      sinon.stub(messageHelper, 'createErrorMessage').returns({ status: 'error' });

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    // A folder an app has not made yet is an answer to the caller, not a fault of
    // the node: a dashboard lists a game's Mods folder before any mod exists.
    it('answers a folder that does not exist with ENOENT and logs no error of its own', async () => {
      const res = { json: sinon.stub() };
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [{ mount: '/mnt/appvolumes/TestApp_Component1' }] });
      const missing = Object.assign(new Error("ENOENT: no such file or directory, scandir '/mnt/appvolumes/TestApp_Component1/appdata/Mods'"), { code: 'ENOENT' });
      sinon.stub(fs, 'readdir').rejects(missing);
      const logError = sinon.stub(log, 'error');

      await fileQueryService.getAppsFolder({ params: { appname: 'TestApp', component: 'Component1' }, query: { folder: 'appdata/Mods' } }, res);

      expect(res.json.firstCall.args[0]).to.deep.equal(messageHelper.createErrorMessage(missing.message, 'Error', 'ENOENT'));
      expect(logError.called).to.equal(false);
    });

    it('logs a listing failure the request did not cause', async () => {
      const res = { json: sinon.stub() };
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({ error: null, mounts: [{ mount: '/mnt/appvolumes/TestApp_Component1' }] });
      sinon.stub(fs, 'readdir').rejects(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
      const logError = sinon.stub(log, 'error');

      await fileQueryService.getAppsFolder({ params: { appname: 'TestApp', component: 'Component1' }, query: {} }, res);

      expect(res.json.firstCall.args[0].status).to.equal('error');
      sinon.assert.calledOnce(logError);
    });

    it('should handle lstat errors', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      sinon.stub(fs, 'readdir').resolves(['file.txt']);
      sinon.stub(fs, 'lstat').rejects(new Error('File not found'));
      sinon.stub(messageHelper, 'createErrorMessage').returns({ status: 'error' });

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      expect(res.json.firstCall.args[0].status).to.equal('error');
    });

    // The containment check is held to the deepest part of the path that
    // exists. A folder that has not been created yet cannot be resolved, and a
    // check that reads "cannot resolve" as "nothing to verify" never sees the
    // directory above it leading out of the volume.
    it('refuses a folder whose existing parent is a link out of the volume', async () => {
      const req = { params: { appname: 'TestApp', component: 'Component1', folder: 'parent/missing' }, query: {} };
      const res = { json: sinon.stub() };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [{ mount: '/mnt/appvolumes/TestApp_Component1' }],
      });
      const parent = '/mnt/appvolumes/TestApp_Component1/parent';
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      sinon.stub(fs, 'lstat').callsFake(async (target) => {
        if (target === `${parent}/missing`) throw enoent;
        return { isSymbolicLink: () => target === parent };
      });
      sinon.stub(fs, 'realpath').callsFake(async (target) => (target === parent ? '/mnt/appvolumes/OtherApp_Component1' : target));
      const readdir = sinon.stub(fs, 'readdir').resolves([]);

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.notCalled(readdir);
    });

    it('should handle mixed files and folders', async () => {
      const req = {
        params: { appname: 'TestApp', component: 'Component1' },
        query: {},
      };
      const res = {
        json: sinon.stub(),
      };

      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getVolumeInfo').resolves({
        error: null,
        mounts: [
          { mount: '/mnt/appvolumes/TestApp_Component1' },
        ],
      });
      // Only the volume root holds these; the size walk descends into `folder`
      // and an unkeyed stub would hand it the same three entries forever.
      sinon.stub(fs, 'readdir').callsFake(async (target) => (target === '/mnt/appvolumes/TestApp_Component1'
        ? ['file.txt', 'folder', 'link.txt']
        : []));

      // Keyed on the path rather than on call order: the containment check
      // lstats the volume root as well, and an ordinal stub answers whichever
      // call happens to arrive first.
      const stats = (kind) => ({
        isDirectory: () => kind === 'dir',
        isFile: () => kind === 'file',
        isSymbolicLink: () => kind === 'link',
        size: 1024,
        birthtime: new Date(),
        mtime: new Date(),
      });
      const byName = {
        'file.txt': stats('file'), folder: stats('dir'), 'link.txt': stats('link'),
      };
      sinon.stub(fs, 'lstat').callsFake(async (target) => byName[path.basename(target)] || stats('dir'));

      sinon.stub(messageHelper, 'createDataMessage').callsFake((data) => ({ status: 'success', data }));

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnce(res.json);
      const response = res.json.firstCall.args[0];
      expect(response.data.length).to.equal(3);
      expect(response.data[0].isFile).to.be.true;
      expect(response.data[1].isDirectory).to.be.true;
      expect(response.data[2].isSymbolicLink).to.be.true;
    });

    // appownerorfluxteam admits the app's owner and the flux team, and refuses the
    // node operator - so the string this asks for is the whole of the policy.
    // A listing of a customer's app volume is theirs, not their host's.
    it('gates the listing on the privilege that refuses the node operator', async () => {
      const req = { params: { appname: 'TestApp', component: 'Component1' }, query: {} };
      const res = { json: sinon.stub() };

      const verifyPrivilege = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);

      await fileQueryService.getAppsFolder(req, res);

      sinon.assert.calledOnceWithExactly(verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'TestApp' });
    });
  });
});
