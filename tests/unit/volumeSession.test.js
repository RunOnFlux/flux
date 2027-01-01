const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { syncthingIgnoreLines } = require('../../ZelBack/src/services/appSystem/volumeReservedNames');

const { Privilege, authOf } = require('../../ZelBack/src/services/utils/privileges');
const os = require('node:os');
const nodePath = require('node:path');
const realFs = require('node:fs/promises');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('volumeSession tests', () => {
  const APPS_FOLDER = '/test/apps/folder/';
  const MOUNT = `${APPS_FOLDER}fluxcomp_myapp`;

  let deviceHelperStub;
  let verificationHelperStub;
  let IOUtilsStub;
  let syncthingServiceStub;
  let ignorePolicyStub;
  let fsStub;
  let volumeSession;

  // The real pathSecurity, not a stub: these cases exist to prove the guards
  // refuse, and a stubbed sanitizePath would let every one of them pass.
  const pathSecurity = require('../../ZelBack/src/services/utils/pathSecurity');

  const mountRow = (target, availableBytes = 1e9) => ({
    source: '/dev/loop3', target, fstype: 'ext4', sizeBytes: 2e9, usedBytes: 1e9, availableBytes, usePercent: 50,
  });

  beforeEach(() => {
    deviceHelperStub = { listMountedFilesystems: sinon.stub().resolves([mountRow(MOUNT)]) };
    verificationHelperStub = { verifyPrivilege: sinon.stub().resolves(true) };
    IOUtilsStub = {
      getFolderSize: sinon.stub().resolves(1000),
      getFileSize: sinon.stub().resolves(500),
    };
    fsStub = {
      lstat: sinon.stub().rejects(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
    };
    syncthingServiceStub = { getConfigFolders: sinon.stub().resolves([]) };
    // The lines syncthing holds for the folder: those of a spec with no mount but its own.
    ignorePolicyStub = { heldLines: sinon.stub().resolves(syncthingIgnoreLines()) };

    volumeSession = proxyquire('../../ZelBack/src/services/appSystem/volumeSession', {
      '../deviceHelper': deviceHelperStub,
      '../verificationHelper': verificationHelperStub,
      '../IOUtils': IOUtilsStub,
      '../utils/pathSecurity': pathSecurity,
      '../utils/appConstants': {
        appsFolder: APPS_FOLDER,
        APP_NAME_REGEX: /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/,
        APP_NAME_REGEX_LEGACY: /^[a-zA-Z0-9]+$/,
      },
      'node:fs/promises': fsStub,
      '../syncthingService': syncthingServiceStub,
      './syncthingIgnorePolicy': ignorePolicyStub,
    });
  });

  afterEach(() => sinon.restore());

  const reqFor = (appname = 'myapp', component = 'comp') => ({ params: { appname, component }, query: {} });

  // A path that exists and is not a symlink, so resolve() gets past its checks.
  const existsAsFile = (hostPath) => fsStub.lstat.withArgs(hostPath).resolves({
    isSymbolicLink: () => false, isDirectory: () => false, size: 500,
  });

  describe('resolveVolumeMount', () => {
    it('selects the mount whose basename is the app identifier', async () => {
      const result = await volumeSession.resolveVolumeMount('myapp', 'comp');
      expect(result.mount).to.equal(MOUNT);
      expect(result.availableBytes).to.equal(1e9);
    });

    it('uses the bare app name for the flat single-component form', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([mountRow(`${APPS_FOLDER}fluxmyapp`)]);
      const result = await volumeSession.resolveVolumeMount('myapp', 'null');
      expect(result.mount).to.equal(`${APPS_FOLDER}fluxmyapp`);
    });

    it('rejects an appname outside the allowed charset before it reaches a comparison', async () => {
      await expect(volumeSession.resolveVolumeMount('my_app', 'comp'))
        .to.be.rejectedWith('appname contains disallowed characters');
      // and never consulted the mount table
      expect(deviceHelperStub.listMountedFilesystems.called).to.equal(false);
    });

    it('rejects a component outside the allowed charset', async () => {
      await expect(volumeSession.resolveVolumeMount('myapp', 'my-comp'))
        .to.be.rejectedWith('component contains disallowed characters');
    });

    it('refuses to guess when one identifier resolves to several mounts', async () => {
      // Never [0]: picking one silently operates on arbitrary data.
      deviceHelperStub.listMountedFilesystems.resolves([mountRow(MOUNT), mountRow(MOUNT)]);
      await expect(volumeSession.resolveVolumeMount('myapp', 'comp'))
        .to.be.rejectedWith('refusing to guess');
    });

    it('refuses a mount that is not under the apps folder', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([mountRow('/elsewhere/fluxcomp_myapp')]);
      await expect(volumeSession.resolveVolumeMount('myapp', 'comp'))
        .to.be.rejectedWith('mounted outside the apps folder');
    });

    it('reports not found when nothing in the mount table matches', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([mountRow(`${APPS_FOLDER}fluxother_app`)]);
      await expect(volumeSession.resolveVolumeMount('myapp', 'comp'))
        .to.be.rejectedWith('Application volume not found');
    });

    it('does not authorise - that is openVolume\'s job', async () => {
      await volumeSession.resolveVolumeMount('myapp', 'comp');
      expect(verificationHelperStub.verifyPrivilege.called).to.equal(false);
    });
  });

  describe('openVolume', () => {
    it('returns a session when the caller owns the app', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      expect(vol.mount).to.equal(MOUNT);
      expect(vol.availableBytes).to.equal(1e9);
    });

    // Whether this copy follows another node's is read once, here. The refusal
    // itself is per path - see 'writes to a copy that follows another node'.
    describe('a copy that follows another node', () => {
      it('opens a volume whose folder is receiveonly: what it may write is decided per path', async () => {
        syncthingServiceStub.getConfigFolders.resolves([{ id: 'fluxcomp_myapp', type: 'receiveonly' }]);

        const vol = await volumeSession.openVolume(reqFor());

        expect(vol.mount).to.equal(MOUNT);
        const appdata = await vol.resolve('appdata/world.sav');
        const error = await vol.refuseReadOnlyWrite(appdata).catch((e) => e);
        expect(error.code).to.equal(409);
        expect(error.name).to.equal('ReadOnlyCopy');
        expect(error.message).to.include('Make changes on that node');
      });

      it('refuses nothing on a volume whose folder is sendreceive', async () => {
        syncthingServiceStub.getConfigFolders.resolves([{ id: 'fluxcomp_myapp', type: 'sendreceive' }]);

        const vol = await volumeSession.openVolume(reqFor());

        await vol.refuseReadOnlyWrite(await vol.resolve('appdata/world.sav'));
      });

      it('refuses nothing on a volume with no folder, whatever another volume\'s folder is', async () => {
        syncthingServiceStub.getConfigFolders.resolves([{ id: 'fluxother_myapp', type: 'receiveonly' }]);

        const vol = await volumeSession.openVolume(reqFor());

        await vol.refuseReadOnlyWrite(await vol.resolve('appdata/world.sav'));
        sinon.assert.calledOnce(syncthingServiceStub.getConfigFolders);
      });

      it('refuses nothing when syncthing cannot be asked', async () => {
        syncthingServiceStub.getConfigFolders.rejects(new Error('ECONNREFUSED'));

        const vol = await volumeSession.openVolume(reqFor());

        await vol.refuseReadOnlyWrite(await vol.resolve('appdata/world.sav'));
      });
    });

    it('authorises before resolving anything', async () => {
      verificationHelperStub.verifyPrivilege.resolves(false);
      await expect(volumeSession.openVolume(reqFor())).to.be.rejectedWith('Unauthorized');
      // no lookup happened on the way to the refusal
      expect(deviceHelperStub.listMountedFilesystems.called).to.equal(false);
    });

    it('refuses with the shape errUnauthorizedMessage has always produced', async () => {
      // These handlers used to call errUnauthorizedMessage directly. They throw
      // now, and a client checking data.code === 401 must not notice.
      verificationHelperStub.verifyPrivilege.resolves(false);
      const error = await volumeSession.openVolume(reqFor()).catch((e) => e);

      expect(error.message).to.equal('Unauthorized. Access denied.');
      expect(error.name).to.equal('Unauthorized');
      expect(error.code).to.equal(401);
    });

    it('checks ownership of the app actually named in the request', async () => {
      const req = reqFor('myapp', 'comp');
      await volumeSession.openVolume(req);
      sinon.assert.calledOnceWithExactly(verificationHelperStub.verifyPrivilege, Privilege.APP_OWNER_OR_FLUX_TEAM, authOf(req), { appName: 'myapp' });
    });

    it('carries the authenticated identity as the session owner', async () => {
      // The one link in the chain nothing else pins. The session's owner is
      // what the job registry scopes reads and cancels by, and a null owner
      // makes every file-operation job readable and cancellable by ANY
      // authenticated caller - jobRegistry.get short-circuits its owner check
      // on null. Production is safe only because this assignment holds.
      const req = reqFor();
      req.headers = { zelidauth: { zelid: '1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC' } };

      const vol = await volumeSession.openVolume(req);

      expect(vol.owner).to.equal('1CbErtneaX2QVyUfwU7JGB7VzvPgrgc3uC');
    });
  });

  describe('resolve', () => {
    it('rejects traversal out of the mount', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.resolve('../../etc/passwd')).to.be.rejected;
    });

    it('rejects an absolute path', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.resolve('/etc/passwd')).to.be.rejected;
    });

    it('rejects a null byte', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.resolve('foo\0bar')).to.be.rejected;
    });

    it('refuses the volume root unless explicitly allowed', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.resolve('')).to.be.rejectedWith('Refusing to operate on the volume root');
      const root = await vol.resolve('', { allowRoot: true });
      expect(root.relative).to.equal('');
    });

    it('reports a missing source as such when the caller requires one', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.resolve('nope.txt', { mustExist: true }))
        .to.be.rejectedWith('nope.txt does not exist');
    });

    it('refuses a name in the root that is not the application\'s', async () => {
      // Syncthing stops replicating a folder whose .stfolder is gone, and the
      // boot sweep reads the operation artefacts to decide whether to restore
      // data or delete it - so writing one is handing that decision an input.
      const vol = await volumeSession.openVolume(reqFor());
      const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

      await expect(vol.resolve('.stfolder')).to.be.rejectedWith('not an application');
      await expect(vol.resolve('.stignore')).to.be.rejectedWith('not an application');
      await expect(vol.resolve('lost+found')).to.be.rejectedWith('not an application');
      await expect(vol.resolve(`.flux-op-${id}`)).to.be.rejectedWith('not an application');
      await expect(vol.resolve('.flux-op')).to.be.rejectedWith('not an application');
    });

    it('refuses the staging directory as a subtree, not merely as a name', async () => {
      // The other reserved names are files with nothing inside them, so refusing
      // the name refused everything. Staging has children, and they are what a
      // live operation is writing - `.flux-op/<id>` names nothing reserved at
      // either end and must still be refused.
      const vol = await volumeSession.openVolume(reqFor());
      const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
      await expect(vol.resolve(`.flux-op/${id}`)).to.be.rejectedWith('not an application');
      await expect(vol.resolve(`.flux-op/${id}/result.zip`)).to.be.rejectedWith('not an application');
      await expect(vol.resolve('.flux-op/anything')).to.be.rejectedWith('not an application');
    });

    it('reserves those names in the root and nowhere else', async () => {
      // They mean something to the reader that looks for them at the folder
      // root; deeper down they are names like any other, and taking them from
      // the owner inside their own data buys nothing.
      const vol = await volumeSession.openVolume(reqFor());
      const inside = await vol.resolve('appdata/.stignore');
      expect(inside.relative).to.equal('appdata/.stignore');
    });

    it('leaves a name that merely resembles an artefact alone', async () => {
      // The identifier shape is the whole rule: a folder called
      // .flux-op-backups is a name a user can legitimately choose.
      const vol = await volumeSession.openVolume(reqFor());
      const chosen = await vol.resolve('.flux-op-backups');
      expect(chosen.relative).to.equal('.flux-op-backups');
    });

    it('lets the sweep name what it is there to clean up', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
      const artefact = await vol.resolve(`.flux-op-${id}`, { allowReserved: true });
      expect(artefact.relative).to.equal(`.flux-op-${id}`);
    });

    it('expresses the operand as a container path, never a host path', async () => {
      // The executor binds the volume at /work and mounts nothing else, so a
      // host path in argv would name a file that does not exist in there.
      const vol = await volumeSession.openVolume(reqFor());
      const resolved = await vol.resolve('uploads/photo.jpg');
      expect(resolved.containerPath).to.equal('/work/uploads/photo.jpg');
      expect(resolved.hostPath).to.equal(`${MOUNT}/uploads/photo.jpg`);
    });
  });

  describe('VolumePath', () => {
    it('cannot be constructed outside the session', () => {
      // The executor accepts only VolumePath, so being able to mint one from a
      // string would defeat the whole arrangement.
      expect(() => new volumeSession.VolumePath('/anywhere', 'anywhere', {}))
        .to.throw('cannot be constructed directly');
    });
  });

  describe('pair', () => {
    it('resolves both operands', async () => {
      existsAsFile(`${MOUNT}/a.txt`);
      const vol = await volumeSession.openVolume(reqFor());
      const { source, destination } = await vol.pair('a.txt', 'archive/a.txt');
      expect(source.containerPath).to.equal('/work/a.txt');
      expect(destination.containerPath).to.equal('/work/archive/a.txt');
    });

    it('rejects identical source and destination', async () => {
      existsAsFile(`${MOUNT}/a.txt`);
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.pair('a.txt', 'a.txt')).to.be.rejectedWith('a.txt is both the source and the destination');
    });

    it('rejects a destination nested inside the source', async () => {
      // A directory copied into itself recurses until the volume fills.
      existsAsFile(`${MOUNT}/uploads`);
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.pair('uploads', 'uploads/backup')).to.be.rejectedWith('Destination uploads/backup is inside source uploads');
    });

    it('rejects a destination that contains the source', async () => {
      // The other direction, and the one overwrite lets through: moving
      // photos/2024 onto photos asks for photos to be replaced by something
      // inside it. flux-op cannot carry that out - displacing the destination
      // takes the source with it - and completing it would delete everything
      // else in photos, which the caller never named. Refused here so the answer
      // is a sentence rather than an exit code from a container.
      existsAsFile(`${MOUNT}/photos/2024`);
      existsAsFile(`${MOUNT}/photos`);
      const vol = await volumeSession.openVolume(reqFor());

      await expect(vol.pair('photos/2024', 'photos', { overwrite: true }))
        .to.be.rejectedWith('Destination photos contains source photos/2024');
    });

    it('still allows operands that merely share a prefix', async () => {
      // photos and photos-2024 are separate entries. A test on the string alone
      // would read the second as living inside the first.
      existsAsFile(`${MOUNT}/photos`);
      const vol = await volumeSession.openVolume(reqFor());

      const { destination } = await vol.pair('photos', 'photos-2024');
      expect(destination.containerPath).to.equal('/work/photos-2024');
    });

    it('does not decide whether an occupied destination is allowed', async () => {
      // That is the publish's `noReplace`, answered by the rename as it acts.
      // Deciding it here would be a verdict about the volume as it was before
      // the container started, on a volume the application writes to throughout.
      existsAsFile(`${MOUNT}/a.txt`);
      existsAsFile(`${MOUNT}/b.txt`);
      const vol = await volumeSession.openVolume(reqFor());

      const { destination } = await vol.pair('a.txt', 'b.txt');
      expect(destination.containerPath).to.equal('/work/b.txt');
    });

    it('pairs a link with a destination at the volume root', async () => {
      // An archive of a listed link stores the link, and only the archive lands
      // at the destination.
      fsStub.lstat.withArgs(`${MOUNT}/stash/lnk`).resolves({ isSymbolicLink: () => true, isDirectory: () => false });
      const vol = await volumeSession.openVolume(reqFor());

      const { source, destination } = await vol.pair('stash/lnk', 'listed.zip');
      expect(source.containerPath).to.equal('/work/stash/lnk');
      expect(destination.containerPath).to.equal('/work/listed.zip');
    });

    it('rejects the volume root as a source', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.pair('', 'somewhere')).to.be.rejectedWith('Refusing to operate on the volume root');
    });
  });

  describe('pairAll', () => {
    it('resolves the destination once for every source', async () => {
      ['a.txt', 'b.txt', 'c.txt'].forEach((name) => existsAsFile(`${MOUNT}/${name}`));
      const vol = await volumeSession.openVolume(reqFor());
      const resolve = sinon.spy(vol, 'resolve');

      const pairs = await vol.pairAll(['a.txt', 'b.txt', 'c.txt'], 'selection.zip');

      expect(resolve.args.filter(([p]) => p === 'selection.zip')).to.have.length(1);
      expect(pairs.map(({ source }) => source.relative)).to.deep.equal(['a.txt', 'b.txt', 'c.txt']);
      expect(new Set(pairs.map(({ destination }) => destination))).to.have.property('size', 1);
    });

    it('applies every pair guard to each source', async () => {
      existsAsFile(`${MOUNT}/a.txt`);
      existsAsFile(`${MOUNT}/uploads`);
      const vol = await volumeSession.openVolume(reqFor());

      await expect(vol.pairAll(['a.txt', 'uploads'], 'uploads/backup.zip'))
        .to.be.rejectedWith('Destination uploads/backup.zip is inside source uploads');
    });

    it('resolves the sources one at a time', async () => {
      // Resolving is filesystem work on the thread pool every request shares,
      // so a list must not queue all of it at once.
      ['a.txt', 'b.txt', 'c.txt'].forEach((name) => existsAsFile(`${MOUNT}/${name}`));
      const vol = await volumeSession.openVolume(reqFor());
      const real = vol.resolve.bind(vol);
      let inFlight = 0;
      let mostInFlight = 0;
      sinon.stub(vol, 'resolve').callsFake(async (userPath, options) => {
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await new Promise((resolve) => { setImmediate(resolve); });
        inFlight -= 1;
        return real(userPath, options);
      });

      await vol.pairAll(['a.txt', 'b.txt', 'c.txt'], 'selection.zip');

      expect(vol.resolve.callCount).to.equal(4);
      expect(mostInFlight).to.equal(1);
    });
  });

  describe('staging', () => {
    it('allocates a recognisable directory inside the volume', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      const staging = vol.staging();
      expect(staging.relative).to.match(/^\.flux-op\/[0-9a-f-]{36}$/);
      expect(staging.hostPath.startsWith(`${MOUNT}/.flux-op/`)).to.equal(true);
      expect(staging.containerPath.startsWith('/work/.flux-op/')).to.equal(true);
    });

    it('allocates a distinct directory each time', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      expect(vol.staging().relative).to.not.equal(vol.staging().relative);
    });
  });

  describe('measure', () => {
    it('measures a directory by what it occupies, not by what its files say', async () => {
      // The figure goes to requireSpace, which compares it against free space -
      // a count of blocks. A one-byte file still costs a whole block, so a tree
      // of small files measured by their own lengths passes a check it cannot
      // meet.
      fsStub.lstat.withArgs(`${MOUNT}/dir`).resolves({
        isSymbolicLink: () => false, isDirectory: () => true, blocks: 8,
      });
      fsStub.lstat.withArgs(`${MOUNT}/dir/tiny`).resolves({
        isDirectory: () => false, isFile: () => true, size: 1, blocks: 8,
      });
      fsStub.readdir = sinon.stub().resolves([]);
      fsStub.readdir.withArgs(`${MOUNT}/dir`).resolves(['tiny']);

      const vol = await volumeSession.openVolume(reqFor());
      const dir = await vol.resolve('dir');

      // The directory's own block plus the file's, not the 1 byte it holds.
      expect(await vol.measure(dir)).to.equal(8192);
    });

    it('measures a file by what it occupies too', async () => {
      fsStub.lstat.withArgs(`${MOUNT}/small`).resolves({
        isSymbolicLink: () => false, isDirectory: () => false, size: 12, blocks: 8,
      });
      const vol = await volumeSession.openVolume(reqFor());
      const file = await vol.resolve('small');

      expect(await vol.measure(file)).to.equal(4096);
    });

    it('measures a symlink as zero', async () => {
      // cp -a and the archivers copy the link, not what it points at.
      fsStub.lstat.withArgs(`${MOUNT}/link`).resolves({ isSymbolicLink: () => true, isDirectory: () => false });
      const vol = await volumeSession.openVolume(reqFor());
      const link = await vol.resolve('link');

      expect(await vol.measure(link)).to.equal(0);
      expect(IOUtilsStub.getFolderSize.called).to.equal(false);
    });

    it('refuses when the source cannot be measured', async () => {
      // Fails closed: treating an unmeasurable source as free would let it
      // through the capacity check, and an operation that runs out of space
      // partway leaves a partial tree the user has to find and clean up.
      // Readable when it is resolved and not when it is measured, which is the
      // ordinary case rather than a contrived one: the application is writing
      // to this volume while the operation is being set up.
      fsStub.lstat.withArgs(`${MOUNT}/dir`)
        .onFirstCall().resolves({ isSymbolicLink: () => false, isDirectory: () => true, blocks: 8 })
        .onSecondCall().rejects(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      const vol = await volumeSession.openVolume(reqFor());
      const dir = await vol.resolve('dir');

      await expect(vol.measure(dir)).to.be.rejectedWith('EACCES');
    });

    it('rejects a plain string', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.measure(`${MOUNT}/a.txt`)).to.be.rejectedWith('requires a VolumePath');
    });
  });

  describe('isDirectory', () => {
    it('answers true for a directory', async () => {
      fsStub.lstat.withArgs(`${MOUNT}/dir`).resolves({ isSymbolicLink: () => false, isDirectory: () => true });
      const vol = await volumeSession.openVolume(reqFor());

      expect(await vol.isDirectory(await vol.resolve('dir'))).to.equal(true);
    });

    it('answers false for a symlink, however it resolves', async () => {
      // An archiver is handed the link itself, so a link to a directory must
      // not be archived as though the tree behind it were the source.
      fsStub.lstat.withArgs(`${MOUNT}/link`).resolves({ isSymbolicLink: () => true, isDirectory: () => false });
      const vol = await volumeSession.openVolume(reqFor());

      expect(await vol.isDirectory(await vol.resolve('link'))).to.equal(false);
    });

    it('rejects a plain string', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      await expect(vol.isDirectory(`${MOUNT}/a.txt`)).to.be.rejectedWith('requires a VolumePath');
    });
  });

  describe('parent', () => {
    it('gives the containing directory', async () => {
      fsStub.lstat.withArgs(`${MOUNT}/a/b.txt`).resolves({ isSymbolicLink: () => false, isDirectory: () => false });
      const vol = await volumeSession.openVolume(reqFor());
      const parent = vol.parent(await vol.resolve('a/b.txt'));

      expect(parent.relative).to.equal('a');
      expect(parent.containerPath).to.equal('/work/a');
    });

    it('gives the volume root for a top-level entry', async () => {
      // dirname of a bare name is '.', which as a host path would be the
      // process working directory rather than the mount.
      fsStub.lstat.withArgs(`${MOUNT}/b.txt`).resolves({ isSymbolicLink: () => false, isDirectory: () => false });
      const vol = await volumeSession.openVolume(reqFor());
      const parent = vol.parent(await vol.resolve('b.txt'));

      expect(parent.relative).to.equal('');
      expect(parent.containerPath).to.equal('/work');
      expect(parent.hostPath).to.equal(MOUNT);
    });

    it('rejects a plain string', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      expect(() => vol.parent(`${MOUNT}/a.txt`)).to.throw('requires a VolumePath');
    });
  });

  describe('requireSpace', () => {
    it('applies headroom rather than accepting an exact fit', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      // 1e9 available: 960_000_000 fits exactly but not with 5% headroom
      expect(() => vol.requireSpace(960_000_000)).to.throw('Not enough free space');
      expect(() => vol.requireSpace(900_000_000)).to.not.throw();
    });

    it('names both numbers so a client can act on the refusal', async () => {
      const vol = await volumeSession.openVolume(reqFor());
      expect(() => vol.requireSpace(2e9)).to.throw(/2100000000 bytes required, 1000000000 bytes available/);
    });

    it('fails closed when free space is unknown', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([mountRow(MOUNT, NaN)]);
      const vol = await volumeSession.openVolume(reqFor());
      expect(() => vol.requireSpace(1)).to.throw('Unable to determine free space');
    });
  });
  // The top folder holds what the containers bind and the node's own folders, and
  // is fixed. On a real disk, because whether a path is one of its entries depends
  // on where the path LANDS.
  describe('the top folder of a volume', () => {
    let tmpRoot;
    let mount;
    let vol;

    beforeEach(async () => {
      tmpRoot = await realFs.mkdtemp(nodePath.join(os.tmpdir(), 'fluxtoplevel-'));
      mount = nodePath.join(tmpRoot, 'fluxcomp_myapp');
      await realFs.mkdir(nodePath.join(mount, 'appdata'), { recursive: true });
      await realFs.mkdir(nodePath.join(mount, 'backup', 'local'), { recursive: true });

      deviceHelperStub.listMountedFilesystems = sinon.stub().resolves([mountRow(mount)]);
      const onDisk = proxyquire('../../ZelBack/src/services/appSystem/volumeSession', {
        '../deviceHelper': deviceHelperStub,
        '../verificationHelper': verificationHelperStub,
        '../IOUtils': IOUtilsStub,
        '../utils/pathSecurity': pathSecurity,
        '../utils/appConstants': {
          appsFolder: `${tmpRoot}/`,
          APP_NAME_REGEX: /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/,
          APP_NAME_REGEX_LEGACY: /^[a-zA-Z0-9]+$/,
        },
        '../syncthingService': syncthingServiceStub,
      });
      vol = await onDisk.openVolume(reqFor());
    });

    afterEach(async () => {
      if (tmpRoot) await realFs.rm(tmpRoot, { recursive: true, force: true });
    });

    const refusedBy = (check, name = 'TopLevelFixed') => async (relative) => {
      const target = await vol.resolve(relative, { allowRoot: true });
      return vol[check](target).then(() => false, (error) => {
        expect(error.code).to.equal(409);
        expect(error.name).to.equal(name);
        return true;
      });
    };
    const writeRefused = refusedBy('refuseTopLevelWrite');
    const removalRefused = refusedBy('refuseTopLevelRemoval');
    const nodeFolderWriteRefused = refusedBy('refuseTopLevelWrite', 'NodeFolderFixed');
    const nodeFolderRemovalRefused = refusedBy('refuseTopLevelRemoval', 'NodeFolderFixed');

    describe('a file mount', () => {
      beforeEach(async () => {
        await realFs.mkdir(nodePath.join(mount, 'file-mounts'));
        await realFs.writeFile(nodePath.join(mount, 'file-mounts', 'settings.json'), 'kept');
        await realFs.link(nodePath.join(mount, 'file-mounts', 'settings.json'), nodePath.join(mount, 'settings.json'));
      });

      it('is addressed by its name at the top, and is the file the folder holds', async () => {
        const target = await vol.resolve('settings.json');

        expect(target.relative).to.equal('file-mounts/settings.json');
        expect(target.hostPath).to.equal(nodePath.join(mount, 'file-mounts', 'settings.json'));
      });

      it('is the folder\'s file also when the name at the top has come apart from it', async () => {
        await realFs.rm(nodePath.join(mount, 'settings.json'));
        await realFs.writeFile(nodePath.join(mount, 'settings.json'), 'stale');

        expect((await vol.resolve('settings.json')).relative).to.equal('file-mounts/settings.json');
      });

      it('can be written by its name: the write lands in the folder, not at the top', async () => {
        expect(await writeRefused('settings.json')).to.equal(false);
      });

      it('cannot be taken away, by its name or as the folder\'s file', async () => {
        expect(await removalRefused('settings.json')).to.equal(true);
        expect(await removalRefused('file-mounts/settings.json')).to.equal(true);
      });

      it('is addressed in its folder as well, and nothing else there is', async () => {
        expect((await vol.resolve('file-mounts/settings.json')).relative).to.equal('file-mounts/settings.json');
        await expect(vol.resolve('file-mounts/notes.txt')).to.be.rejectedWith('is not an application\'s to write');
        await realFs.writeFile(nodePath.join(mount, 'file-mounts', 'left.txt'), 'not a mount');
        await expect(vol.resolve('file-mounts/left.txt')).to.be.rejectedWith('is not an application\'s to write');
        await expect(vol.resolve('file-mounts/sub/settings.json')).to.be.rejectedWith('is not an application\'s to write');
      });

      it('has a folder that is named only by a caller that resolves each entry it writes', async () => {
        await expect(vol.resolve('file-mounts')).to.be.rejectedWith('is not an application\'s to write');
        expect((await vol.resolve('file-mounts', { allowFileMountsFolder: true })).relative).to.equal('file-mounts');
      });

      it('is not reached through a link that lands in its folder', async () => {
        await realFs.symlink('../file-mounts', nodePath.join(mount, 'appdata', 'in'));

        await expect(vol.resolve('appdata/in/notes.txt')).to.be.rejectedWith('is not an application\'s to write');
      });

      it('takes a plain file in its place, and neither a link nor a folder', async () => {
        await realFs.writeFile(nodePath.join(mount, 'appdata', 'new.json'), 'new');
        await realFs.symlink('/etc/hostname', nodePath.join(mount, 'appdata', 'linked'));
        await realFs.mkdir(nodePath.join(mount, 'appdata', 'folder'));
        const destination = await vol.resolve('settings.json');
        const placing = async (relative) => vol.refuseNotPlainAsFileMount({ source: await vol.resolve(relative), destination })
          .then(() => 'taken', (error) => `${error.code} ${error.name}`);

        expect(await placing('appdata/new.json')).to.equal('taken');
        expect(await placing('appdata/linked')).to.equal('409 NotAPlainFile');
        expect(await placing('appdata/folder')).to.equal('409 NotAPlainFile');
        // anywhere else a link is the owner's to place
        await vol.refuseNotPlainAsFileMount({ source: await vol.resolve('appdata/linked'), destination: await vol.resolve('appdata/elsewhere') });
      });

      it('gives a name that is a folder at the top no meaning in the file-mounts folder', async () => {
        await realFs.writeFile(nodePath.join(mount, 'file-mounts', 'appdata'), 'not a mount');

        expect((await vol.resolve('appdata')).relative).to.equal('appdata');
      });
    });

    it('refuses a write that would make an entry there', async () => {
      expect(await writeRefused('new')).to.equal(true);
      expect(await writeRefused('listed.zip')).to.equal(true);
    });

    it('refuses the top folder itself', async () => {
      // An upload pointed at it lands its files there.
      expect(await writeRefused('')).to.equal(true);
      expect(await removalRefused('')).to.equal(true);
    });

    it('refuses a write that would replace a file there', async () => {
      await realFs.writeFile(nodePath.join(mount, 'note.txt'), 'kept');

      expect(await writeRefused('note.txt')).to.equal(true);
    });

    it('lets through a write into a folder that is there, and anything below one', async () => {
      expect(await writeRefused('appdata')).to.equal(false);
      expect(await writeRefused('backup')).to.equal(false);
      expect(await writeRefused('appdata/world.sav')).to.equal(false);
      expect(await writeRefused('backup/upload/new/deeper')).to.equal(false);
    });

    it('refuses a write spelled below appdata that lands as an entry there', async () => {
      // `ln -s .. /data/up` is something the app can run in its own container.
      await realFs.symlink('..', nodePath.join(mount, 'appdata', 'up'));

      expect(await writeRefused('appdata/up/new')).to.equal(true);
      expect(await writeRefused('appdata/up')).to.equal(true);
      // through the link and into appdata again
      expect(await writeRefused('appdata/up/appdata/world.sav')).to.equal(false);
    });

    it('refuses a write through a link that resolves nowhere', async () => {
      await realFs.symlink('../gone/deeper', nodePath.join(mount, 'backup', 'dangling'));

      expect(await writeRefused('backup/dangling')).to.equal(true);
    });

    it('refuses taking an entry away from it', async () => {
      await realFs.writeFile(nodePath.join(mount, 'note.txt'), 'kept');

      expect(await removalRefused('appdata')).to.equal(true);
      expect(await removalRefused('backup')).to.equal(true);
      expect(await removalRefused('note.txt')).to.equal(true);
    });

    describe('the node\'s folders below it', () => {
      beforeEach(async () => {
        await realFs.mkdir(nodePath.join(mount, 'backup', 'remote'));
      });

      it('cannot be taken away, and what they hold can', async () => {
        await realFs.writeFile(nodePath.join(mount, 'backup', 'local', 'backup_comp.tar.gz'), 'x');
        await realFs.mkdir(nodePath.join(mount, 'backup', 'upload'));

        expect(await nodeFolderRemovalRefused('backup/local')).to.equal(true);
        expect(await nodeFolderRemovalRefused('backup/remote')).to.equal(true);
        expect(await nodeFolderRemovalRefused('backup/local/backup_comp.tar.gz')).to.equal(false);
        // a folder of the owner's beside them
        expect(await nodeFolderRemovalRefused('backup/upload')).to.equal(false);
      });

      it('are written into, and nothing is put at their names', async () => {
        expect(await nodeFolderWriteRefused('backup/local')).to.equal(false);
        expect(await nodeFolderWriteRefused('backup/local/backup_comp.tar.gz')).to.equal(false);

        await realFs.rmdir(nodePath.join(mount, 'backup', 'remote'));
        expect(await nodeFolderWriteRefused('backup/remote')).to.equal(true);
        // below a name the node has not filled yet, as an upload's folders are made
        expect(await nodeFolderWriteRefused('backup/remote/new.tar.gz')).to.equal(false);
      });

      it('leave a link or a file at one of their names the owner\'s to remove, and to nothing else', async () => {
        await realFs.rmdir(nodePath.join(mount, 'backup', 'remote'));
        await realFs.rmdir(nodePath.join(mount, 'backup', 'local'));
        await realFs.symlink('../appdata', nodePath.join(mount, 'backup', 'remote'));
        await realFs.writeFile(nodePath.join(mount, 'backup', 'local'), 'a file');

        expect(await nodeFolderRemovalRefused('backup/remote')).to.equal(false);
        expect(await nodeFolderRemovalRefused('backup/local')).to.equal(false);
        expect(await nodeFolderWriteRefused('backup/local')).to.equal(true);
      });

      it('are judged by where the entry is, not how it is spelled', async () => {
        await realFs.symlink('../backup', nodePath.join(mount, 'appdata', 'b'));

        expect(await nodeFolderRemovalRefused('appdata/b/local')).to.equal(true);
        // the link itself is an entry of appdata
        expect(await nodeFolderRemovalRefused('appdata/b')).to.equal(false);
      });
    });

    it('judges a removal by where the entry is, not how it is spelled or where it points', async () => {
      await realFs.symlink('..', nodePath.join(mount, 'appdata', 'up'));
      await realFs.writeFile(nodePath.join(mount, 'appdata', 'world.sav'), 'x');

      // the link itself is an entry of appdata
      expect(await removalRefused('appdata/up')).to.equal(false);
      expect(await removalRefused('appdata/world.sav')).to.equal(false);
      // spelled below appdata, an entry of the top folder
      expect(await removalRefused('appdata/up/appdata')).to.equal(true);
    });
  });

  // A standby's copy is receiveonly: a write into the replicated tree there is
  // lost, and a write to what .stignore keeps on this node - /backup, where a
  // backup taken from the standby writes its archive - is not. On a real disk,
  // because which of the two a path is depends on where it LANDS.
  describe('writes to a copy that follows another node', () => {
    let tmpRoot;
    let mount;
    let vol;

    beforeEach(async () => {
      tmpRoot = await realFs.mkdtemp(nodePath.join(os.tmpdir(), 'fluxreadonly-'));
      mount = nodePath.join(tmpRoot, 'fluxcomp_myapp');
      await realFs.mkdir(nodePath.join(mount, 'appdata'), { recursive: true });
      await realFs.mkdir(nodePath.join(mount, 'backup', 'local'), { recursive: true });

      deviceHelperStub.listMountedFilesystems = sinon.stub().resolves([mountRow(mount)]);
      const onDisk = proxyquire('../../ZelBack/src/services/appSystem/volumeSession', {
        '../deviceHelper': deviceHelperStub,
        '../verificationHelper': verificationHelperStub,
        '../IOUtils': IOUtilsStub,
        '../utils/pathSecurity': pathSecurity,
        '../utils/appConstants': {
          appsFolder: `${tmpRoot}/`,
          APP_NAME_REGEX: /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/,
          APP_NAME_REGEX_LEGACY: /^[a-zA-Z0-9]+$/,
        },
        '../syncthingService': { getConfigFolders: sinon.stub().resolves([{ id: 'fluxcomp_myapp', type: 'receiveonly' }]) },
        './syncthingIgnorePolicy': ignorePolicyStub,
      });
      vol = await onDisk.openVolume(reqFor());
    });

    afterEach(async () => {
      if (tmpRoot) await realFs.rm(tmpRoot, { recursive: true, force: true });
    });

    const refusedBy = (check) => async (...relatives) => {
      const targets = [];
      // eslint-disable-next-line no-restricted-syntax
      for (const relative of relatives) {
        // eslint-disable-next-line no-await-in-loop
        targets.push(await vol.resolve(relative, { allowRoot: true }));
      }
      return vol[check](...targets).then(() => false, (error) => {
        expect(error.code).to.equal(409);
        return true;
      });
    };
    const refused = refusedBy('refuseReadOnlyWrite');
    const removalRefused = refusedBy('refuseReadOnlyRemoval');

    it('refuses a write into the replicated tree', async () => {
      expect(await refused('appdata/world.sav')).to.equal(true);
      expect(await refused('appdata')).to.equal(true);
      expect(await refused('config.ini')).to.equal(true);
    });

    it('judges a name at the top by the lines syncthing holds for the folder', async () => {
      ignorePolicyStub.heldLines.resolves(syncthingIgnoreLines(['cache'], ['appdata', 'mods']));

      expect(await refused('appdata/world.sav')).to.equal(true);
      expect(await refused('mods/a.pak')).to.equal(true);
      // Neither admitted by a line nor sent: it stays on this node.
      expect(await refused('export.zip')).to.equal(false);
      expect(await refused('cache/pak0.pak')).to.equal(false);
      sinon.assert.alwaysCalledWith(ignorePolicyStub.heldLines, 'fluxcomp_myapp');
    });

    it('refuses every write while syncthing has not said which lines it holds', async () => {
      ignorePolicyStub.heldLines.resolves(null);

      expect(await refused('appdata/world.sav')).to.equal(true);
      expect(await refused('backup/local/backup_comp.tar.gz')).to.equal(true);
    });

    it('refuses the volume root itself', async () => {
      // An upload pointed at the root lands its files there.
      expect(await refused('')).to.equal(true);
    });

    it('lets through a write that stays on this node', async () => {
      // The backup a standby takes: archive appdata, write the result in backup/local,
      // and clear the previous one first.
      expect(await refused('backup/local/backup_comp.tar.gz')).to.equal(false);
      expect(await refused('backup/local')).to.equal(false);
      expect(await refused('backup/upload/new/deeper')).to.equal(false);
    });

    it('refuses when any one of the paths is replicated', async () => {
      // A move out of backup into appdata removes one and creates the other.
      expect(await refused('backup/a.tar.gz', 'appdata/a.tar.gz')).to.equal(true);
    });

    it('refuses a write spelled under backup that lands in the replicated tree', async () => {
      // `ln -s ../appdata backup/in` is something the app can run in its own container.
      await realFs.symlink('../appdata', nodePath.join(mount, 'backup', 'in'));

      expect(await refused('backup/in/world.sav')).to.equal(true);
    });

    it('refuses a write INTO a folder that is a link into the replicated tree', async () => {
      // An upload's files go inside its folder, so the folder is followed.
      await realFs.symlink('../appdata', nodePath.join(mount, 'backup', 'in'));

      expect(await refused('backup/in')).to.equal(true);
    });

    it('refuses a folder that does not exist yet below such a link', async () => {
      // The upload's mkdir -p would create appdata/new/deeper.
      await realFs.symlink('../appdata', nodePath.join(mount, 'backup', 'in'));

      expect(await refused('backup/in/new/deeper')).to.equal(true);
    });

    it('refuses a write through a link that resolves nowhere', async () => {
      // Where a write through it would land cannot be known, so it is not
      // allowed. (resolve() already refuses one ABOVE the target.)
      await realFs.symlink('../appdata/gone', nodePath.join(mount, 'backup', 'dangling'));

      expect(await refused('backup/dangling')).to.equal(true);
    });

    it('judges a removal by where the entry is, not where it points', async () => {
      // Removing the link unlinks it in backup/ and leaves appdata alone.
      await realFs.symlink('../appdata', nodePath.join(mount, 'backup', 'in'));

      expect(await removalRefused('backup/in')).to.equal(false);
      expect(await removalRefused('appdata/world.sav')).to.equal(true);
      expect(await removalRefused('backup/in/world.sav')).to.equal(true);
    });

    it('lets backup/ through when the volume root sits behind a link', async () => {
      // macOS's tmpdir is one: the resolved root and an unresolved path must
      // never be compared, or every backup/ write computes as `..` and is refused.
      // The apps folder is reached through a link; the volume is the same one.
      const linkedApps = nodePath.join(tmpRoot, 'linked-apps');
      await realFs.symlink(tmpRoot, linkedApps);
      const linkedMount = nodePath.join(linkedApps, 'fluxcomp_myapp');
      const behindLink = proxyquire('../../ZelBack/src/services/appSystem/volumeSession', {
        '../deviceHelper': { listMountedFilesystems: sinon.stub().resolves([mountRow(linkedMount)]) },
        '../verificationHelper': verificationHelperStub,
        '../IOUtils': IOUtilsStub,
        '../utils/pathSecurity': pathSecurity,
        '../utils/appConstants': {
          appsFolder: `${linkedApps}/`,
          APP_NAME_REGEX: /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/,
          APP_NAME_REGEX_LEGACY: /^[a-zA-Z0-9]+$/,
        },
        '../syncthingService': { getConfigFolders: sinon.stub().resolves([{ id: 'fluxcomp_myapp', type: 'receiveonly' }]) },
        './syncthingIgnorePolicy': ignorePolicyStub,
      });
      vol = await behindLink.openVolume(reqFor());
      expect(vol.mount).to.equal(linkedMount);

      expect(await refused('backup/local/new/backup_comp.tar.gz')).to.equal(false);
      expect(await refused('appdata/new')).to.equal(true);
    });

    it('does not take /backup from a name that only starts with it', async () => {
      expect(await refused('backups/a.tar.gz')).to.equal(true);
    });
  });

  // On a real disk, deliberately. What this decides is where a path LEADS, and
  // a stubbed filesystem has no symlinks to lead anywhere - so the bypass
  // cannot be written against one at all.
  describe('reserved names, decided from where a path lands', () => {
    const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    let tmpRoot;
    let mount;
    let vol;

    beforeEach(async () => {
      tmpRoot = await realFs.mkdtemp(nodePath.join(os.tmpdir(), 'fluxreserved-'));
      mount = nodePath.join(tmpRoot, 'fluxcomp_myapp');
      await realFs.mkdir(mount);

      deviceHelperStub.listMountedFilesystems = sinon.stub().resolves([mountRow(mount)]);
      // The real node:fs/promises, so a symlink on disk is what answers.
      const onDisk = proxyquire('../../ZelBack/src/services/appSystem/volumeSession', {
        '../syncthingService': { getConfigFolders: sinon.stub().rejects(new Error('syncthing is not asked in a unit test')) },
        '../deviceHelper': deviceHelperStub,
        '../verificationHelper': verificationHelperStub,
        '../IOUtils': IOUtilsStub,
        '../utils/pathSecurity': pathSecurity,
        '../utils/appConstants': {
          appsFolder: `${tmpRoot}/`,
          APP_NAME_REGEX: /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/,
          APP_NAME_REGEX_LEGACY: /^[a-zA-Z0-9]+$/,
        },
      });
      vol = await onDisk.openVolume(reqFor());
    });

    afterEach(async () => {
      if (tmpRoot) await realFs.rm(tmpRoot, { recursive: true, force: true });
    });

    it('refuses a reserved name reached through a symlink the app made itself', async () => {
      // `ln -s . here` is something an app runs in its own container. The path
      // then carries a separator, so a test on the string never fires, and it
      // resolves inside the mount, so containment is satisfied - both
      // truthfully, and neither is the question being asked.
      await realFs.symlink('.', nodePath.join(mount, 'here'));

      await expect(vol.resolve('here/.stignore')).to.be.rejectedWith('not an application');
      await expect(vol.resolve('here/.stfolder')).to.be.rejectedWith('not an application');
      await expect(vol.resolve(`here/.flux-op-${ID}`)).to.be.rejectedWith('not an application');
    });

    it('refuses the staging subtree and the file-mounts folder below a link, in a folder that does not exist yet', async () => {
      await realFs.mkdir(nodePath.join(mount, '.flux-op'));
      await realFs.mkdir(nodePath.join(mount, 'file-mounts'));
      await realFs.mkdir(nodePath.join(mount, 'appdata'));
      await realFs.symlink('../.flux-op', nodePath.join(mount, 'appdata', 'mine'));
      await realFs.symlink('../file-mounts', nodePath.join(mount, 'appdata', 'in'));

      await expect(vol.resolve(`appdata/mine/new/${ID}`)).to.be.rejectedWith('not an application');
      await expect(vol.resolve('appdata/in/sub/settings.json')).to.be.rejectedWith('not an application');
      // The canary: a folder that does not exist yet beside them is the app's.
      expect((await vol.resolve('appdata/new/world.sav')).relative).to.equal('appdata/new/world.sav');
    });

    it('refuses one reached through a chain of them', async () => {
      // Nothing stops the app nesting the trick, and a check that only looked
      // one level up would pass this.
      await realFs.mkdir(nodePath.join(mount, 'a'));
      await realFs.symlink('..', nodePath.join(mount, 'a', 'up'));

      await expect(vol.resolve('a/up/.stignore')).to.be.rejectedWith('not an application');
    });

    it('refuses one in the root when the mount is a real directory', async () => {
      // The case that looks redundant next to the stubbed test above and is
      // not: here the mount EXISTS, so the comparison runs on resolved paths
      // rather than on two strings neither of which resolves. os.tmpdir() is
      // itself a symlink on macOS, so a check that compared the parent against
      // the unresolved mount would stop refusing here and every other test in
      // this block would still pass.
      await expect(vol.resolve('.stignore')).to.be.rejectedWith('not an application');
      await expect(vol.resolve(`.flux-op-${ID}`)).to.be.rejectedWith('not an application');
    });

    it('still allows those names in a directory that is really a directory', async () => {
      // The reserved set is root-only on purpose. Deciding from the real path
      // must not take these names from the owner deeper in their own data.
      await realFs.mkdir(nodePath.join(mount, 'appdata'));

      const inside = await vol.resolve('appdata/.stignore');
      expect(inside.relative).to.equal('appdata/.stignore');
    });

    it('still allows a name that only resembles an artefact', async () => {
      const chosen = await vol.resolve('.flux-op-backups');
      expect(chosen.relative).to.equal('.flux-op-backups');
    });
  });
});
