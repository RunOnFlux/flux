const chai = require('chai');
const fs = require('fs');
const sinon = require('sinon');
const backupRestoreService = require('../../ZelBack/src/services/backupRestoreService');
const IOUtils = require('../../ZelBack/src/services/IOUtils');
const pathSecurity = require('../../ZelBack/src/services/utils/pathSecurity');
const volumeExecutor = require('../../ZelBack/src/services/appSystem/volumeExecutor');
const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');
const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const verificationHelper = require('../../ZelBack/src/services/verificationHelper');

const { expect } = chai;

function responseRecorder() {
  return {
    json: sinon.stub(),
    setHeader: sinon.stub(),
    write: sinon.stub(),
    end: sinon.stub(),
    download: sinon.stub(),
    sendFile: sinon.stub(),
  };
}

function messageOf(res) {
  return res.json.firstCall.args[0].data.message;
}

describe('backupRestoreService tests', () => {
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

  // Every endpoint here is app-scoped, and the node operator is admitted to none
  // of them. appownerorfluxteam admits the app's owner and the flux team, and refuses
  // the node operator - so the string a handler asks for is the whole of the
  // policy; what each privilege admits is pinned in verificationHelperUtils.test.js.
  //
  // These read and delete a customer's archives: the local backup list, the size
  // of a remote one, the volume's own contents, a download of a stored file, and
  // its removal. Driven as a table because completeness is the point - one
  // handler left on the wider privilege is the whole hole.
  describe('the node operator is refused every app-scoped endpoint', () => {
    const handlers = [
      { name: 'getVolumeDataOfComponent', params: { appname: 'myapp', component: 'comp' } },
      { name: 'getLocalBackupList', params: { appname: 'myapp', path: '/backup' } },
      { name: 'getRemoteFileSize', params: { appname: 'myapp', fileurl: 'https://example.invalid/a.tar.gz' } },
      { name: 'removeBackupFile', params: { appname: 'myapp', filepath: '/backup/a.tar.gz' } },
      { name: 'downloadLocalFile', params: { appname: 'myapp', filepath: '/backup/a.tar.gz' } },
    ];

    handlers.forEach(({ name, params }) => {
      it(`${name} asks for the privilege that refuses the node operator`, async () => {
        const verifyPrivilege = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(false);
        const req = { params, query: {} };
        const res = responseRecorder();

        await backupRestoreService[name](req, res);

        sinon.assert.calledOnceWithExactly(verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'myapp' });
      });
    });
  });

  // Holding the privilege over one app is the whole of what these handlers check,
  // and the path they then act on arrives separately - so the privilege has to be
  // bound to the volume the path reaches, or any app owner on the node reaches
  // every other tenant's archives. Authorization is granted throughout: what is
  // under test is what a genuinely authorized owner of `myapp` may address.
  describe('an authorized app owner reaches only their own volume', () => {
    const appname = 'myapp';

    // An app is mounted at `<appsFolder>/flux<app>`, or at
    // `<appsFolder>/flux<component>_<app>` once per component when it composes.
    const reachable = [
      { what: 'its single-component volume', dir: 'fluxmyapp' },
      { what: 'a component volume of the same app', dir: 'fluxmongo_myapp' },
    ];

    // The app name is the field after the separator, never the one before it and
    // never a prefix of the directory, so each of these names a different tenant.
    const refused = [
      { what: "another tenant's single-component volume", dir: 'fluxvictim' },
      { what: "another tenant's component volume", dir: 'fluxmongo_victim' },
      { what: 'a longer app name that starts with this one', dir: 'fluxmyappextra' },
      { what: 'a volume whose component is named after this app', dir: 'fluxmyapp_victim' },
    ];

    beforeEach(() => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
    });

    reachable.forEach(({ what, dir }) => {
      it(`lists ${what}`, async () => {
        const getPathFileList = sinon.stub(IOUtils, 'getPathFileList').resolves([{ name: 'backup_comp.tar.gz' }]);
        const vPath = `${appsFolder}${dir}/backup/local`;
        const req = { params: { appname, path: vPath }, query: {} };

        await backupRestoreService.getLocalBackupList(req, responseRecorder());

        sinon.assert.calledOnce(getPathFileList);
        expect(getPathFileList.firstCall.args[0]).to.equal(vPath);
      });

      it(`removes a backup file from ${what}`, async () => {
        const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');
        const filepath = `${appsFolder}${dir}/backup/local/backup_comp.tar.gz`;
        const req = { params: { appname, filepath }, query: {} };

        await backupRestoreService.removeBackupFile(req, responseRecorder());

        sinon.assert.calledOnceWithExactly(removeFile, filepath);
      });
    });

    refused.forEach(({ what, dir }) => {
      it(`refuses to list ${what}`, async () => {
        const getPathFileList = sinon.stub(IOUtils, 'getPathFileList').resolves([{ name: 'backup_comp.tar.gz' }]);
        const req = { params: { appname, path: `${appsFolder}${dir}/backup/local` }, query: {} };
        const res = responseRecorder();

        await backupRestoreService.getLocalBackupList(req, res);

        sinon.assert.notCalled(getPathFileList);
        expect(messageOf(res)).to.equal('Path validation failed..');
      });

      it(`refuses to remove a backup file from ${what}`, async () => {
        const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');
        const req = { params: { appname, filepath: `${appsFolder}${dir}/backup/local/backup_comp.tar.gz` }, query: {} };
        const res = responseRecorder();

        await backupRestoreService.removeBackupFile(req, res);

        sinon.assert.notCalled(removeFile);
        expect(messageOf(res)).to.equal('Path validation failed..');
      });

      it(`refuses to download from ${what}`, async () => {
        const req = { params: { appname, filepath: `${appsFolder}${dir}/backup/local/backup_comp.tar.gz` }, query: {} };
        const res = responseRecorder();

        await backupRestoreService.downloadLocalFile(req, res);

        expect(messageOf(res)).to.equal('Path validation failed..');
      });
    });

    // The download's sink resolves symlinks and streams the file, so it is not
    // stubbable from here; the discriminator is that its own volume gets past
    // validation and fails later on the archive that is not there.
    it('lets a download of its own volume past validation', async () => {
      const req = { params: { appname, filepath: `${appsFolder}fluxmyapp/backup/local/backup_comp.tar.gz` }, query: {} };
      const res = responseRecorder();

      await backupRestoreService.downloadLocalFile(req, res);

      expect(messageOf(res)).to.not.equal('Path validation failed..');
    });

    it('refuses an app name carrying the component separator', async () => {
      const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');
      const req = {
        params: { appname: 'mongo_victim', filepath: `${appsFolder}fluxmongo_victim/backup/local/backup_comp.tar.gz` },
        query: {},
      };
      const res = responseRecorder();

      await backupRestoreService.removeBackupFile(req, res);

      sinon.assert.notCalled(removeFile);
      expect(messageOf(res)).to.equal('Path validation failed..');
    });

  });

  // The query-string form read `number` for the app name, so every caller that
  // passed `?appname=` authorized against the empty string and was refused.
  // A path inside the caller's own volume can still name another tenant's data,
  // if something in it is a symlink: the literal path passes every textual check
  // and only resolution shows where it lands. The boundary resolution is held to
  // is the app's OWN volume - appsFolder holds every tenant's, so a link from one
  // volume into another stays inside it.
  //
  // Each endpoint asserted separately because each resolves for itself, and a
  // handler that forgot to is invisible in a test of the others.
  describe('a symlink out of the app volume is refused', () => {
    const appname = 'myapp';
    const volume = `${appsFolder}fluxmyapp`;
    const escapes = `${appsFolder}fluxvictim/backup/local/secret.tar.gz`;

    // Identity except for the one path that leads out, so the control and the
    // refusal differ by where resolution lands and by nothing else.
    // The deepest existing ancestor is the path itself here, and it is not a
    // symlink on the host - the link is one the resolution follows.
    const onDisk = () => sinon.stub(fs.promises, 'lstat').resolves({ isSymbolicLink: () => false });
    const resolvesOutward = (escaping) => {
      onDisk();
      sinon.stub(fs.promises, 'realpath').callsFake(async (target) => (target === escaping ? escapes : target));
    };

    beforeEach(() => {
      sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
    });

    it('refuses to list a directory that resolves into another volume', async () => {
      const vPath = `${volume}/backup/local`;
      resolvesOutward(vPath);
      const getPathFileList = sinon.stub(IOUtils, 'getPathFileList').resolves([]);

      await backupRestoreService.getLocalBackupList({ params: { appname, path: vPath }, query: {} }, responseRecorder());

      sinon.assert.notCalled(getPathFileList);
    });

    it('removes a link by its own name in the folder that was opened, never what it leads to', async () => {
      const filepath = `${volume}/backup/local/link.tar.gz`;
      resolvesOutward(filepath);
      const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');

      await backupRestoreService.removeBackupFile({ params: { appname, filepath }, query: {} }, responseRecorder());

      // unlink acts on the entry itself, and the entry is named through the opened folder
      sinon.assert.calledOnceWithExactly(removeFile, `${volume}/backup/local/link.tar.gz`);
      sinon.assert.calledOnceWithExactly(pathSecurity.openDirectoryIn, `${volume}/backup/local`, volume);
    });

    it('refuses to remove from a backup folder that really is somewhere else', async () => {
      const filepath = `${volume}/backup/local/a.tar.gz`;
      pathSecurity.openDirectoryIn.callsFake(async () => ({ handle: { close: async () => {} }, entries: '/proc/self/fd/9', real: `${volume}/appdata/mine` }));
      const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');
      const res = responseRecorder();

      await backupRestoreService.removeBackupFile({ params: { appname, filepath }, query: {} }, res);

      sinon.assert.notCalled(removeFile);
      expect(messageOf(res)).to.include('not a plain directory');
    });

    it('refuses to remove an archive while the node holds the volume', async () => {
      const filepath = `${volume}/backup/local/a.tar.gz`;
      sinon.stub(volumeExecutor, 'isVolumeReserved').withArgs('fluxmyapp').returns(true);
      const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');
      const res = responseRecorder();

      await backupRestoreService.removeBackupFile({ params: { appname, filepath }, query: {} }, res);

      sinon.assert.notCalled(removeFile);
      expect(messageOf(res)).to.include('a backup or a restore is running on this volume');
    });

    it('takes a path into one of the volume\'s own backup folders and no deeper', async () => {
      const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');
      const refused = [
        `${volume}/appdata/backup/upload/x.tar.gz`,
        `${volume}/backup/upload/sub/x.tar.gz`,
        `${volume}/backup/other/x.tar.gz`,
        `${volume}/backup/x.tar.gz`,
      ];
      // eslint-disable-next-line no-restricted-syntax
      for (const filepath of refused) {
        const res = responseRecorder();
        // eslint-disable-next-line no-await-in-loop
        await backupRestoreService.removeBackupFile({ params: { appname, filepath }, query: {} }, res);
        expect(messageOf(res), filepath).to.equal('Path validation failed..');
      }
      sinon.assert.notCalled(removeFile);
    });

    it('refuses to download a file that resolves into another volume', async () => {
      const filepath = `${volume}/backup/local/link.tar.gz`;
      resolvesOutward(filepath);
      const res = responseRecorder();

      await backupRestoreService.downloadLocalFile({ params: { appname, filepath }, query: {} }, res);

      // sendFile is destructured at require time, so what it did is not
      // observable from here - the refusal itself is, and it names the boundary.
      expect(messageOf(res)).to.match(/outside allowed directory/);
    });

    // The case the weaker check cannot see: the file itself does not exist, so
    // resolving it raises ENOENT and "cannot resolve" reads as "safe". The
    // directory holding it is the symlink, and it leads out of the volume.
    it('refuses a path whose existing ancestor is a link out, even when the leaf does not exist', async () => {
      const dir = `${volume}/backup/local`;
      const filepath = `${dir}/gone.tar.gz`;
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      sinon.stub(fs.promises, 'lstat').callsFake(async (target) => {
        if (target === filepath) throw enoent;
        return { isSymbolicLink: () => target === dir };
      });
      sinon.stub(fs.promises, 'realpath').callsFake(async (target) => (target === dir ? escapes : target));
      const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');

      await backupRestoreService.removeBackupFile({ params: { appname, filepath }, query: {} }, responseRecorder());

      sinon.assert.notCalled(removeFile);
    });

    // The control: same paths, resolution landing where it started. Without it
    // the three above would pass against a handler that refuses everything.
    it('allows each of them when resolution stays inside the volume', async () => {
      onDisk();
      sinon.stub(fs.promises, 'realpath').callsFake(async (target) => target);
      const dir = `${volume}/backup/local`;
      const filepath = `${dir}/real.tar.gz`;
      const getPathFileList = sinon.stub(IOUtils, 'getPathFileList').resolves([{ name: 'real.tar.gz' }]);
      const removeFile = sinon.stub(IOUtils, 'removeFile').resolves('removed');
      const res = responseRecorder();

      await backupRestoreService.getLocalBackupList({ params: { appname, path: dir }, query: {} }, responseRecorder());
      await backupRestoreService.removeBackupFile({ params: { appname, filepath }, query: {} }, responseRecorder());
      await backupRestoreService.downloadLocalFile({ params: { appname, filepath }, query: {} }, res);

      sinon.assert.calledOnce(getPathFileList);
      sinon.assert.calledOnce(removeFile);
      // The download reaches the real file read and fails there, which is past
      // the boundary check - the refusal above is the only thing being excluded.
      expect(messageOf(res)).to.not.match(/outside allowed directory/);
    });
  });

  describe('getLocalBackupList accepts its parameters from the query string', () => {
    it('reads the app name from the query rather than another parameter', async () => {
      const verifyPrivilege = sinon.stub(verificationHelper, 'verifyPrivilege').resolves(true);
      sinon.stub(IOUtils, 'getPathFileList').resolves([{ name: 'backup_comp.tar.gz' }]);
      const req = {
        params: {},
        query: { appname: 'myapp', path: `${appsFolder}fluxmyapp/backup/local`, number: 'false' },
      };

      await backupRestoreService.getLocalBackupList(req, responseRecorder());

      sinon.assert.calledOnceWithExactly(verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'myapp' });
    });
  });

  describe('removeUnfinishedArchives', () => {
    const os = require('os');
    const path = require('path');
    let volume;
    let local;

    beforeEach(() => {
      fs.mkdirSync(appsFolder, { recursive: true });
      volume = fs.mkdtempSync(path.join(appsFolder, 'fluxunfinished-'));
      local = path.join(volume, 'backup', 'local');
    });

    afterEach(() => fs.rmSync(volume, { recursive: true, force: true }));

    it('removes the file an archive was being written as, and nothing else in the folder', async () => {
      fs.mkdirSync(local, { recursive: true });
      fs.writeFileSync(path.join(local, 'backup_web.tar.gz.partial'), 'half');
      fs.writeFileSync(path.join(local, 'backup_web.tar.gz'), 'whole');
      fs.writeFileSync(path.join(local, 'notes.partial'), 'the owner\'s');
      fs.symlinkSync('/etc/hostname', path.join(local, 'link.tar.gz.partial'));
      fs.mkdirSync(path.join(local, 'folder.tar.gz.partial'));

      expect(await backupRestoreService.removeUnfinishedArchives(volume)).to.equal(1);

      expect(fs.readdirSync(local).sort()).to.deep.equal(['backup_web.tar.gz', 'folder.tar.gz.partial', 'link.tar.gz.partial', 'notes.partial']);
    });

    it('finds none in a volume without the folder', async () => {
      expect(await backupRestoreService.removeUnfinishedArchives(volume)).to.equal(0);
    });

    it('removes nothing through a link at backup/local', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'unfinished-outside-'));
      try {
        fs.writeFileSync(path.join(outside, 'backup_web.tar.gz.partial'), 'x');
        fs.mkdirSync(path.join(volume, 'backup'));
        fs.symlinkSync(outside, local);

        const refusal = await backupRestoreService.removeUnfinishedArchives(volume).then(() => null, (error) => error);

        expect(refusal).to.be.an('error');

        expect(fs.existsSync(path.join(outside, 'backup_web.tar.gz.partial'))).to.equal(true);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  describe('cleanLocalBackup', () => {
    const os = require('os');
    const path = require('path');

    // The volume is the app owner's to fill: a link left at backup/local would have
    // the reaper unlink old files wherever it points.
    it('leaves alone what a link at backup/local points to', async () => {
      fs.mkdirSync(appsFolder, { recursive: true });
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-outside-'));
      const volume = fs.mkdtempSync(path.join(appsFolder, 'fluxreaptest-'));
      try {
        fs.writeFileSync(path.join(outside, 'node-file.tar.gz'), 'x');
        fs.mkdirSync(path.join(volume, 'backup'));
        fs.symlinkSync(outside, path.join(volume, 'backup', 'local'));
        const later = Date.now() + 3 * 24 * 60 * 60 * 1000;
        sinon.stub(Date, 'now').returns(later);

        await backupRestoreService.cleanLocalBackup();

        expect(fs.existsSync(path.join(outside, 'node-file.tar.gz'))).to.equal(true);
      } finally {
        fs.rmSync(volume, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it('still removes an old archive from a plain backup/local', async () => {
      fs.mkdirSync(appsFolder, { recursive: true });
      const volume = fs.mkdtempSync(path.join(appsFolder, 'fluxreaptest-'));
      try {
        fs.mkdirSync(path.join(volume, 'backup', 'local'), { recursive: true });
        fs.writeFileSync(path.join(volume, 'backup', 'local', 'old.tar.gz'), 'x');
        const later = Date.now() + 3 * 24 * 60 * 60 * 1000;
        sinon.stub(Date, 'now').returns(later);

        await backupRestoreService.cleanLocalBackup();

        expect(fs.existsSync(path.join(volume, 'backup', 'local', 'old.tar.gz'))).to.equal(false);
      } finally {
        fs.rmSync(volume, { recursive: true, force: true });
      }
    });
  });
});
