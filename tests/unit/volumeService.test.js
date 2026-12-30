const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

chai.use(chaiAsPromised);
const { expect } = chai;

// A real fs rejection carries a `code`; a bare Error carries only a message,
// and `code` is what tells "not there" from "could not look". A fixture
// without it exercises the wrong branch.
const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
const mountedAnew = require('../../ZelBack/src/services/appMonitoring/mountedAnew');

describe('volumeService tests', () => {
  const APPS_FOLDER = '/test/apps/folder/';
  const APP_VOLUMES = '/test/flux/appvolumes';
  const LEGACY_APP_VOLUMES = '/test/fluxappvolumes';
  let dockerServiceStub;
  let serviceHelperStub;
  let mountParserStub;
  let fsStub;
  let topLevelStub;
  let fileMountsStub;
  let sharedVolumesStub;
  let openTopStub;
  let deviceHelperStub;
  let appsRuntimeStateStub;
  let tamperStub;
  let logStub;
  let volumeService;
  // The device a filesystem tool is given, and the images attached and devices detached for it.
  // Answered here, so that no test's own behaviours have to know of them.
  const LOOP = '/dev/loop9';
  let toolLoops;

  beforeEach(() => {
    dockerServiceStub = { getAppIdentifier: sinon.stub() };
    toolLoops = { attached: [], detached: [], refused: false };
    const loopAnswer = ({ params }) => {
      if (params[0] === '--nooverlap') {
        toolLoops.attached.push(params.at(-1));
        return toolLoops.refused ? { error: new Error('no free loop device'), stdout: '', stderr: '' } : { error: null, stdout: `${LOOP}\n`, stderr: '' };
      }
      if (params[0] !== '-d') return null;
      toolLoops.detached.push(...params.slice(1));
      return { error: null, stdout: '', stderr: '' };
    };
    // runCommand defaults to success ({ error: null }); tests override as needed
    serviceHelperStub = {
      runCommand: sinon.stub().resolves({ error: null, stdout: '', stderr: '' }),
      // Answered by the behaviours given for runCommand, and seen among its calls.
      runStreamingCommand: async (command, options) => {
        const { error } = await serviceHelperStub.runCommand(command, options);
        return { error, stderr: '', idleKilled: false, code: error ? error.code ?? null : 0 };
      },
    };
    mountParserStub = {
      parseContainerData: sinon.stub(),
      getRequiredLocalPaths: sinon.stub(),
      MountType: {
        PRIMARY: 'primary',
        DIRECTORY: 'directory',
        FILE: 'file',
        COMPONENT_PRIMARY: 'component_primary',
        COMPONENT_DIRECTORY: 'component_directory',
        COMPONENT_FILE: 'component_file',
      },
    };
    // readFile rejecting drives isPathMounted onto its mountpoint-command
    // fallback, so tests can keep expressing mountedness via runCommand; the
    // isPathMounted describe covers the mountinfo path with real fixtures
    fsStub = {
      promises: {
        access: sinon.stub(),
        readdir: sinon.stub().resolves([]),
        readFile: sinon.stub().rejects(new Error('no mountinfo')),
        open: sinon.stub().rejects(Object.assign(new Error('denied'), { code: 'EACCES' })),
        // A mount point is a directory unless a test says otherwise: that is
        // what makes it somewhere a volume image can be written.
        stat: sinon.stub().resolves({ isDirectory: () => true }),
        // Not followed, because what matters is what is AT the app's path.
        lstat: sinon.stub().resolves({ isDirectory: () => true }),
      },
    };
    deviceHelperStub = { listMountedFilesystems: sinon.stub().resolves([]), listAllMounts: sinon.stub().resolves([]) };
    // The top folder takes its flag, and work asked for with it open is run.
    topLevelStub = {
      restAsSpecified: sinon.stub().resolves(),
      settleTopLevel: sinon.stub().resolves(),
      withTopLevelOpen: sinon.stub().callsFake((mount, work) => work()),
      withTopLevel: sinon.stub().callsFake((mount, work) => work(openTopStub)),
    };
    openTopStub = sinon.stub().resolves();
    sharedVolumesStub = { volumeIsCatchingUp: sinon.stub().returns(false), volumesCatchingUp: sinon.stub().returns([]) };
    fileMountsStub = {
      settle: sinon.stub().resolves(),
      folderRelative: (name) => `file-mounts/${name}`,
    };
    // Nothing recorded unless a test says so: that is a node that has never
    // created a volume through this code, which is every legacy install.
    appsRuntimeStateStub = {
      getVolumeImage: sinon.stub().resolves(null),
      setVolumeImage: sinon.stub().resolves(),
      setVolumeHostFilesystem: sinon.stub().resolves(),
      isVolumeOwed: sinon.stub().resolves(false),
      getShrinkIntent: sinon.stub().resolves(null),
      setShrinkIntent: sinon.stub().resolves(),
      getShrinkingInPlace: sinon.stub().resolves(false),
      setShrinkingInPlace: sinon.stub().resolves(),
      isFilesystemRepaired: sinon.stub().resolves(false),
      setFilesystemRepaired: sinon.stub().resolves(),
    };
    tamperStub = { recordEvent: sinon.stub().resolves() };
    logStub = {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    };

    volumeService = proxyquire('../../ZelBack/src/services/utils/volumeService', {
      '../dockerService': dockerServiceStub,
      '../serviceHelper': {
        runCommand: async (command, options) => (command === 'losetup' && loopAnswer(options)) || serviceHelperStub.runCommand(command, options),
        runStreamingCommand: (...args) => serviceHelperStub.runStreamingCommand(...args),
      },
      './mountParser': mountParserStub,
      // The real APP_VOLUME_MOUNT_OPTIONS, not a placeholder: the assertion
      // below is what stops nosuid/nodev being dropped, so a stubbed value
      // would let the test pass against a mount that no longer sets them.
      './appConstants': {
        appsFolder: APPS_FOLDER,
        appVolumesPath: APP_VOLUMES,
        legacyAppVolumesPath: LEGACY_APP_VOLUMES,
        volumeShrinkPath: '/test/flux/volumeshrink',
        volumeLookPath: '/test/flux/volumelook',
        APP_VOLUME_MOUNT_OPTIONS: require('../../ZelBack/src/services/utils/appConstants').APP_VOLUME_MOUNT_OPTIONS,
      },
      '../../lib/log': logStub,
      '../deviceHelper': deviceHelperStub,
      '../appManagement/appsRuntimeState': appsRuntimeStateStub,
      '../appTamperingDetectionService': tamperStub,
      '../appSystem/volumeTopLevel': topLevelStub,
      '../appSystem/fileMounts': fileMountsStub,
      '../appLifecycle/sharedVolumes': sharedVolumesStub,
      fs: { promises: fsStub.promises },
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  const callsFor = (cmd) => serviceHelperStub.runCommand.getCalls().filter((c) => c.args[0] === cmd);

  // per-command dispatcher for runCommand; unlisted commands succeed
  const dispatchRunCommand = (behaviours) => {
    serviceHelperStub.runCommand.callsFake(async (cmd, options) => {
      const behaviour = behaviours[cmd];
      if (!behaviour) return { error: null, stdout: '', stderr: '' };
      return behaviour(options);
    });
  };

  // one /proc/self/mountinfo line per mounted path (field 5 is the mount point)
  const mountinfoWith = (...paths) => paths
    .map((p, i) => `${400 + i} 29 7:${i} / ${p} rw,relatime shared:${i} - ext4 /dev/loop${i} rw`)
    .join('\n');

  describe('removeUnfinishedVolume', () => {
    const row = (target) => ({
      source: '/dev/sdb1', target, fstype: 'ext4', sizeBytes: 1e12, usedBytes: 0, availableBytes: 1e12,
    });

    it('removes the build name and prepared contents on every disk a volume can be built on, and nothing under the image\'s own name', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([row('/dat')]);

      await volumeService.removeUnfinishedVolume('fluxdb_app');

      const build = callsFor('rm').find((c) => c.args[1].params[0] === '-rf').args[1].params.slice(1);
      const expected = [APP_VOLUMES, LEGACY_APP_VOLUMES, '/dat'].flatMap((dir) => [
        `${dir}/fluxdb_appFLUXFSVOL.partial`, `${dir}/fluxdb_appFLUXFSVOL.contents`]);
      expect(build).to.have.members(expected);
      // and a shrink's copy, never the image
      const copies = callsFor('rm').find((c) => c.args[1].params[0] === '-f').args[1].params.slice(1);
      expect(copies).to.have.members([APP_VOLUMES, LEGACY_APP_VOLUMES, '/dat'].map((dir) => `${dir}/fluxdb_appFLUXFSVOL.shrink`));
    });

    it('still clears the appvolumes locations when the mount table cannot be read', async () => {
      deviceHelperStub.listMountedFilesystems.rejects(new Error('findmnt failed'));

      await volumeService.removeUnfinishedVolume('fluxdb_app');

      const removed = callsFor('rm').flatMap((c) => c.args[1].params);
      expect(removed).to.include(`${APP_VOLUMES}/fluxdb_appFLUXFSVOL.partial`);
    });
  });

  describe('isPathMounted tests', () => {
    it('should return true when mountinfo lists the path as a mount point', async () => {
      fsStub.promises.readFile.resolves(mountinfoWith('/dat', '/some/dir'));
      const result = await volumeService.isPathMounted('/some/dir');
      expect(result).to.be.true;
      // no process spawned - this is the whole point of the mountinfo read
      expect(callsFor('mountpoint')).to.have.lengthOf(0);
    });

    it('should return false when mountinfo does not list the path', async () => {
      fsStub.promises.readFile.resolves(mountinfoWith('/dat', '/some/dir/deeper'));
      const result = await volumeService.isPathMounted('/some/dir');
      expect(result).to.be.false;
      expect(callsFor('mountpoint')).to.have.lengthOf(0);
    });

    it('should normalize a trailing slash on the queried path', async () => {
      fsStub.promises.readFile.resolves(mountinfoWith('/some/dir'));
      const result = await volumeService.isPathMounted('/some/dir/');
      expect(result).to.be.true;
    });

    it('should decode octal-escaped characters in mount points', async () => {
      // mountinfo escapes spaces as \040
      fsStub.promises.readFile.resolves(mountinfoWith('/some/dir\\040with\\040space'));
      const result = await volumeService.isPathMounted('/some/dir with space');
      expect(result).to.be.true;
    });

    it('should fall back to the mountpoint command when mountinfo is unreadable', async () => {
      const result = await volumeService.isPathMounted('/some/dir');
      expect(result).to.be.true;
      const probe = callsFor('mountpoint');
      expect(probe).to.have.lengthOf(1);
      expect(probe[0].args[1].params).to.deep.equal(['-q', '/some/dir']);
    });

    it('should return false from the fallback when mountpoint -q fails', async () => {
      serviceHelperStub.runCommand.resolves({ error: new Error('not a mountpoint'), stdout: '', stderr: '' });
      const result = await volumeService.isPathMounted('/some/dir');
      expect(result).to.be.false;
    });
  });

  describe('readMounts tests', () => {
    it('answers for every path from one read', async () => {
      fsStub.promises.readFile.resolves(mountinfoWith('/dat', '/some/dir', '/other/dir\\040with\\040space'));
      fsStub.promises.readFile.resetHistory();

      const mounted = await volumeService.readMounts();

      expect([mounted('/some/dir'), mounted('/some/dir/'), mounted('/other/dir with space'), mounted('/some/dir/deeper'), mounted('/absent')])
        .to.deep.equal([true, true, true, false, false]);
      sinon.assert.calledOnce(fsStub.promises.readFile);
      expect(callsFor('mountpoint')).to.have.lengthOf(0);
    });

    it('is null when mountinfo is unreadable, and spawns nothing', async () => {
      expect(await volumeService.readMounts()).to.equal(null);
      expect(callsFor('mountpoint')).to.have.lengthOf(0);
    });
  });

  describe('placementVolumesInGib tests', () => {
    const mount = (source, target, sizeBytes, fstype = 'ext4') => ({
      source, target, fstype, sizeBytes, usedBytes: 0, availableBytes: sizeBytes,
    });

    it('counts block-backed volumes', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        mount('/dev/sda1', '/dat', 1e12),
        mount('/dev/sdb1', '/dat2', 2e12),
      ]);

      const result = await volumeService.placementVolumesInGib();
      expect(result.map((v) => v.mount)).to.deep.equal(['/dat2', '/dat']);
    });

    it('excludes a volume whose contents would not survive a reboot', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        mount('/dev/sda1', '/dat', 1e12),
        mount('tmpfs', '/run', 2e12, 'tmpfs'),
      ]);

      const result = await volumeService.placementVolumesInGib();
      expect(result.map((v) => v.mount)).to.deep.equal(['/dat']);
    });

    it('excludes storage on another machine, which is not the node to advertise', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        mount('/dev/sda1', '/dat', 1e12),
        mount('nas:/export', '/mnt/nas', 4e12, 'nfs4'),
      ]);

      const result = await volumeService.placementVolumesInGib();
      expect(result.map((v) => v.mount)).to.deep.equal(['/dat']);
    });

    it('excludes a loop device, which is an app volume rather than a host disk', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        mount('/dev/sda1', '/dat', 1e12),
        mount('/dev/loop3', '/dat/apps/fluxcomp_app', 2e12),
      ]);

      const result = await volumeService.placementVolumesInGib();
      expect(result.map((v) => v.mount)).to.deep.equal(['/dat']);
    });

    it('excludes a boot filesystem', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        mount('/dev/sda1', '/dat', 1e12),
        mount('/dev/sda2', '/boot', 2e12),
      ]);

      const result = await volumeService.placementVolumesInGib();
      expect(result.map((v) => v.mount)).to.deep.equal(['/dat']);
    });

    it('includes a loop-mounted root, which is the host disk on some images', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        mount('/dev/sda1', '/dat', 1e12),
        mount('/dev/loop0', '/', 2e12),
      ]);

      const result = await volumeService.placementVolumesInGib();
      expect(result.map((v) => v.mount)).to.deep.equal(['/', '/dat']);
    });

    it('reports whole GiB', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sda1', target: '/dat', sizeBytes: 1e12, usedBytes: 4e11, availableBytes: 6e11 },
      ]);

      const [volume] = await volumeService.placementVolumesInGib();
      expect(volume).to.deep.equal({
        filesystem: '/dev/sda1', mount: '/dat', size: 931, used: 373, available: 559,
      });
    });

    it('counts the room for an app in the unit the app will spend', async () => {
      // The number this produces is compared against an app's `hdd`, and that
      // is spent by `fallocate -l <hdd>G`, which util-linux reads as 1024^3.
      // Free space worth exactly twenty of those has to read as 20 - and
      // twenty DECIMAL GB has to read as less, or a node admits an app it is
      // 7.4% short for and finds out when fallocate returns ENOSPC.
      const twentyGib = 20 * (1024 ** 3);
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sda1', target: '/dat', sizeBytes: twentyGib, usedBytes: 0, availableBytes: twentyGib },
      ]);
      expect((await volumeService.placementVolumesInGib())[0].available).to.equal(20);

      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sda1', target: '/dat', sizeBytes: 2e10, usedBytes: 0, availableBytes: 2e10 },
      ]);
      expect((await volumeService.placementVolumesInGib())[0].available).to.be.below(20);
    });
  });

  // Where an image may be FOUND is wider than where one may be PUT. A disk the
  // kernel remounted read-only after an I/O error still holds the image and
  // still reads; refusing to look there reports it missing, and the node then
  // records a tampering event against an operator whose disk failed.
  describe('a read-only host filesystem', () => {
    const roMount = {
      source: '/dev/sdb1', target: '/mnt/data', fstype: 'ext4', readOnly: true, sizeBytes: 1e12, usedBytes: 0, availableBytes: 1e12,
    };

    it('is still searched for an existing image', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([roMount]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/mnt/data/fluxcomp_appFLUXFSVOL').resolves();

      const found = await volumeService.getVolumeFilePath('fluxcomp_app');

      expect(found.path).to.equal('/mnt/data/fluxcomp_appFLUXFSVOL');
    });

    it('is reported as what it is, not as a missing image', async () => {
      deviceHelperStub.listAllMounts.resolves([roMount]);
      expect(await volumeService.isOnReadOnlyFilesystem('/mnt/data/fluxcomp_appFLUXFSVOL')).to.equal(true);
    });

    // "No row says read-only" is a fact only once every row has been seen. A
    // table that did not arrive has not established that the disk is writable,
    // and this gates whether the volume is mounted at all.
    it('does not answer at all when the mount table cannot be read', async () => {
      deviceHelperStub.listAllMounts.rejects(new Error('findmnt failed'));

      await expect(volumeService.isOnReadOnlyFilesystem('/mnt/data/fluxcomp_appFLUXFSVOL'))
        .to.be.rejectedWith(/findmnt failed/);
    });

    it('does not claim a writable filesystem is read-only', async () => {
      deviceHelperStub.listAllMounts.resolves([{ ...roMount, readOnly: false }]);
      expect(await volumeService.isOnReadOnlyFilesystem('/mnt/data/fluxcomp_appFLUXFSVOL')).to.equal(false);
    });

    // A path sits under several mounts; only the deepest describes the disk
    // the bytes are on. Keyed the other way, a read-only `/` would condemn
    // every volume on every other disk.
    it('asks the deepest mount, not the widest', async () => {
      deviceHelperStub.listAllMounts.resolves([
        { ...roMount, target: '/', readOnly: true },
        { ...roMount, target: '/mnt/data', readOnly: false },
      ]);
      expect(await volumeService.isOnReadOnlyFilesystem('/mnt/data/fluxcomp_appFLUXFSVOL')).to.equal(false);
    });

    // Mounts stacked on one path are listed in mountinfo order and the last
    // is the one the kernel resolves through, so both directions are pinned:
    // reading the shadowed row answers about a filesystem nothing can reach.
    it('reads the mount stacked on top, not the one it shadows', async () => {
      deviceHelperStub.listAllMounts.resolves([
        { ...roMount, target: '/mnt/data', readOnly: false },
        { ...roMount, target: '/mnt/data', source: '/dev/sdc1', readOnly: true },
      ]);
      expect(await volumeService.isOnReadOnlyFilesystem('/mnt/data/fluxcomp_appFLUXFSVOL')).to.equal(true);
    });

    it('does not report a shadowed read-only mount when the top one is writable', async () => {
      deviceHelperStub.listAllMounts.resolves([
        { ...roMount, target: '/mnt/data', readOnly: true },
        { ...roMount, target: '/mnt/data', source: '/dev/sdc1', readOnly: false },
      ]);
      expect(await volumeService.isOnReadOnlyFilesystem('/mnt/data/fluxcomp_appFLUXFSVOL')).to.equal(false);
    });
  });

  // `--real` drops the pseudo filesystems, so the disk's own row is all it
  // shows - and the disk is writable. What a write to that path actually
  // lands on is the read-only thing mounted over it, which only the full
  // table carries. This refusal decides whether an app runs.
  describe('a read-only mount that is not block-backed', () => {
    it('is what the answer is taken from', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sdb1', target: '/mnt/data', fstype: 'ext4', readOnly: false },
      ]);
      deviceHelperStub.listAllMounts.resolves([
        { source: '/dev/sdb1', target: '/mnt/data', fstype: 'ext4', readOnly: false },
        { source: 'overlay', target: '/mnt/data', fstype: 'overlay', readOnly: true },
      ]);

      expect(await volumeService.isOnReadOnlyFilesystem('/mnt/data/fluxcomp_appFLUXFSVOL')).to.equal(true);
    });
  });

  // Where an image may be PUT is a narrower question than where one may be
  // FOUND. An earlier release placed by source alone, taking any /dev/ mount
  // whatever its type, so images sit on these filesystems on nodes today.
  // Narrowing the search to the types a new image may be created on reports
  // every one of them missing.
  describe('a filesystem an image may not be placed on', () => {
    const row = (fstype) => ({
      source: '/dev/sdb1', target: '/mnt/data', fstype, readOnly: false, sizeBytes: 1e12, usedBytes: 0, availableBytes: 1e12,
    });

    ['exfat', 'vfat', 'msdos', 'ntfs', 'ntfs3', 'fuseblk'].forEach((fstype) => {
      it(`is still searched for an existing image: ${fstype}`, async () => {
        deviceHelperStub.listMountedFilesystems.resolves([row(fstype)]);
        fsStub.promises.access.rejects(enoent());
        fsStub.promises.access.withArgs('/mnt/data/fluxcomp_appFLUXFSVOL').resolves();

        const found = await volumeService.getVolumeFilePath('fluxcomp_app');

        expect(found.path).to.equal('/mnt/data/fluxcomp_appFLUXFSVOL');
      });
    });

    // The counterpart, so the two questions cannot quietly become one again:
    // storage on another machine is neither placed on nor searched.
    it('is not searched when the storage is on another machine', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: 'nas:/vol0', target: '/mnt/nas', fstype: 'nfs4', readOnly: false, sizeBytes: 1e12, usedBytes: 0, availableBytes: 1e12 },
      ]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/mnt/nas/fluxcomp_appFLUXFSVOL').resolves();

      const found = await volumeService.getVolumeFilePath('fluxcomp_app');

      expect(found.path).to.equal(null);
    });
  });

  // A container runtime's own storage is not a place an image may be found. On
  // a storage driver backed by real filesystems, each container's root is a
  // mount like any other - so a file the container's owner put there would
  // otherwise be answered as the app's volume and loop-mounted as root.
  describe("a container runtime's storage", () => {
    it('is not searched for an image, even when one is sitting there', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: 'rpool/docker/3f9c1e', target: '/var/lib/docker/zfs/graph/3f9c1e', fstype: 'zfs', sizeBytes: 1e12, usedBytes: 0, availableBytes: 1e12 },
      ]);
      // The planted file exists; the real volume is in appvolumes.
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/var/lib/docker/zfs/graph/3f9c1e/fluxweb_victimFLUXFSVOL').resolves();

      const found = await volumeService.getVolumeFilePath('fluxweb_victim');

      expect(found.path).to.equal(null);
    });

    // The directory itself is not the runtime's container storage, it is where
    // an operator mounted docker a disk of its own - and development places
    // images there once the root disk fills. Refusing it would lose an image
    // that is sitting on the node.
    it('is not the disk the operator mounted at that path, which still holds images', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sdb1', target: '/var/lib/docker', fstype: 'ext4', sizeBytes: 9e11, usedBytes: 0, availableBytes: 9e11 },
      ]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/var/lib/docker/fluxweb_appFLUXFSVOL').resolves();

      const found = await volumeService.getVolumeFilePath('fluxweb_app');

      expect(found.path).to.equal('/var/lib/docker/fluxweb_appFLUXFSVOL');
    });
  });

  // What the node wrote down when it made the volume. A lookup cannot be
  // answered by a file somebody else named, which is the weakness every
  // exclusion rule in the search exists to compensate for.
  describe('the image this node recorded', () => {
    beforeEach(() => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
    });

    // The search still runs - a caller removing an app needs the image found
    // whatever the database is doing - but it cannot settle whether what it
    // finds is the one this node put there, and it says so.
    it('searches on, and says the record was not read', async () => {
      appsRuntimeStateStub.getVolumeImage.rejects(new Error('MongoNetworkError'));
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/test/flux/appvolumes/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.path).to.equal('/test/flux/appvolumes/fluxapp1FLUXFSVOL');
      expect(result.recordSettled, 'an unread record was reported as settled').to.equal(false);
      expect(result.blocked).to.equal('record_unreadable');
    });

    it('says the record is settled when it read', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves(null);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/test/flux/appvolumes/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.recordSettled).to.equal(true);
    });

    it('is used without searching the disks at all', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: 'u-1' });
      fsStub.promises.access.resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result).to.deep.include({ path: '/mnt/data/fluxapp1FLUXFSVOL', conclusive: true, blocked: null });
      // the mount table is never read, so nothing a search could be fooled by matters
      sinon.assert.notCalled(deviceHelperStub.listMountedFilesystems);
    });

    it('falls back to the search when the recorded image is gone', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/gone/fluxapp1FLUXFSVOL', fsUuid: 'u-1' });
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.path).to.equal('/dat/fluxapp1FLUXFSVOL');
    });
  });

  describe('an image is checked against the stamp this node gave it', () => {
    beforeEach(() => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.readdir.resolves([]);
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'someone-elses-uuid\n', stderr: '' }),
      });
    });

    // blkid keys its cache on the path, so a file replaced at a path it has
    // probed before is answered with the previous file's UUID. Without the
    // cache disabled the check reports a match for exactly the substitution it
    // exists to catch.
    it('probes the image with the blkid cache disabled', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1' });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      await volumeService.ensureAppVolumeMounted('app1');

      const blkid = callsFor('blkid');
      expect(blkid, 'the image was never probed').to.have.lengthOf.at.least(1);
      expect(blkid[0].args[1].params).to.deep.equal(['-c', '/dev/null', '-o', 'value', '-s', 'UUID', '/dat/fluxapp1FLUXFSVOL']);
    });

    it('refuses a file that is not the image this node created', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1' });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'volume_image_unrecognised' });
      expect(callsFor('mount')).to.have.lengthOf(0);
    });

    // A record naming a path this node no longer uses describes an image that
    // is not there. Refusing the real volume on that basis loses the app's
    // data for good, and no other writer repairs it - so the record is
    // replaced by what the mount just proved.
    it('adopts the image it found when the record names a path that is gone', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/gone/fluxapp1FLUXFSVOL', fsUuid: 'from-a-volume-that-went' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'the-real-one\n', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted, 'the genuine volume was refused over a stale record').to.be.true;
      sinon.assert.calledWith(appsRuntimeStateStub.setVolumeImage, 'fluxapp1', '/dat/fluxapp1FLUXFSVOL', 'the-real-one');
    });

    it('mounts the image whose stamp matches', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'someone-elses-uuid' });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.true;
      expect(callsFor('mount')).to.have.lengthOf(1);
    });

    // A stamp that cannot be read is not a mismatch, and the mount refuses
    // anything that is not a filesystem anyway.
    it('does not refuse on a stamp it cannot read', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: new Error('cannot open'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.true;
    });
  });

  // A node that upgrades with its apps running has the answer already: the
  // loop device names its own backing file. Nothing is searched for and
  // nothing is taken on a filename.
  describe('what a mounted volume teaches a node that never recorded it', () => {
    it('reads the image path from the kernel and records it', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves(null);
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8')
        .resolves('/mnt/data/fluxapp1FLUXFSVOL\n');
      dispatchRunCommand({ blkid: async () => ({ error: null, stdout: 'learned-uuid\n', stderr: '' }) });

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: true, alreadyMounted: true });
      sinon.assert.calledWith(appsRuntimeStateStub.setVolumeImage, 'fluxapp1', '/mnt/data/fluxapp1FLUXFSVOL', 'learned-uuid');
    });

    // The search runs once for a legacy image: what it found is recorded the
    // moment the mount proves it real, and the lookup answers ever after.
    it('records an image the search found, once it is known to mount', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves(null);
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'found-uuid\n', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.true;
      sinon.assert.calledWith(appsRuntimeStateStub.setVolumeImage, 'fluxapp1', '/dat/fluxapp1FLUXFSVOL', 'found-uuid');
    });

    // Mounts stack, and the one a path resolves through is the one added last.
    // Learning from the first row records the image a later mount has already
    // hidden - which the next boot then mounts, as stale data, silently.
    it('learns from the mount the path resolves through, not the one beneath it', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves(null);
      const dir = `${APPS_FOLDER}fluxapp1`;
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8').resolves(
        `400 29 7:0 / ${dir} rw,relatime shared:0 - ext4 /dev/loop0 rw\n`
        + `401 29 7:1 / ${dir} rw,relatime shared:1 - ext4 /dev/loop9 rw`,
      );
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8').resolves('/mnt/data/shadowed.img\n');
      fsStub.promises.readFile.withArgs('/sys/block/loop9/loop/backing_file', 'utf8').resolves('/mnt/data/visible.img\n');
      dispatchRunCommand({ blkid: async () => ({ error: null, stdout: 'u-visible\n', stderr: '' }) });

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.calledWith(appsRuntimeStateStub.setVolumeImage, 'fluxapp1', '/mnt/data/visible.img', 'u-visible');
    });

    // The kernel marks an unlinked backing file, and that path never resolves
    // again. Recording it stores a way back to nothing.
    it('records nothing when the backing file has been deleted', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves(null);
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8')
        .resolves('/mnt/data/fluxapp1FLUXFSVOL (deleted)\n');

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: true, alreadyMounted: true });
      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });

    // A record carrying a path but no stamp skips the check before a mount, so
    // the component keeps the behaviour the stamp exists to replace. One
    // unreadable probe must not settle that for good.
    it('takes the stamp again when the record has a path but none', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: null });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8')
        .resolves('/mnt/data/fluxapp1FLUXFSVOL\n');
      dispatchRunCommand({ blkid: async () => ({ error: null, stdout: 'late-uuid\n', stderr: '' }) });

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.calledWith(appsRuntimeStateStub.setVolumeImage, 'fluxapp1', '/mnt/data/fluxapp1FLUXFSVOL', 'late-uuid');
    });

    // The kernel not saying is not permission to stamp the recorded path: a
    // volume mounted from somewhere else would get a complete record for a
    // file the app is not running on, and every later boot would mount that
    // one and pass the check.
    it('records nothing when the kernel will not say what the mount resolves through', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: null });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8')
        .rejects(new Error('EACCES'));
      dispatchRunCommand({ blkid: async () => ({ error: null, stdout: 'late-uuid\n', stderr: '' }) });

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });

    it('does not overwrite a record it already has', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: 'u-1' });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });

    // A recorded path is where an image was PUT. A volume re-created elsewhere
    // leaves that path naming a file this mount does not use, and stamping it
    // hardens the record onto data the app is not running on.
    it('takes the stamp from what the mount resolves through, not the recorded path', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/old/fluxapp1FLUXFSVOL', fsUuid: null });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8')
        .resolves('/mnt/live/fluxapp1FLUXFSVOL\n');
      dispatchRunCommand({ blkid: async () => ({ error: null, stdout: 'u-live\n', stderr: '' }) });

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.calledWith(appsRuntimeStateStub.setVolumeImage, 'fluxapp1', '/mnt/live/fluxapp1FLUXFSVOL', 'u-live');
    });

    // A record that could not be read is not a record that is absent. Writing
    // one here would describe the mount by a path nothing confirmed.
    it('records nothing when the record could not be read', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.rejects(new Error('MongoNetworkError'));
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      // everything a relearn needs is available, so nothing else can be what
      // stops one happening
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8')
        .resolves('/mnt/data/fluxapp1FLUXFSVOL\n');
      dispatchRunCommand({ blkid: async () => ({ error: null, stdout: 'u-1\n', stderr: '' }) });

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: true, alreadyMounted: true });
      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });
  });

  // Two recorders, two contracts. Writing down a volume that already works is
  // bookkeeping and must never fail a mount; writing down one that has just
  // been reformatted supersedes a record that now describes an image which no
  // longer exists, and a silent failure there refuses the real volume for good.
  describe('recording an image', () => {
    it('does not fail over bookkeeping for a volume that already works', async () => {
      appsRuntimeStateStub.setVolumeImage.rejects(new Error('mongo unavailable'));

      await volumeService.recordVolumeImage('fluxapp1', '/mnt/data/img', 'u-1');

      sinon.assert.called(logStub.warn);
    });

    it('fails when a newly created volume cannot be recorded', async () => {
      appsRuntimeStateStub.setVolumeImage.rejects(new Error('mongo unavailable'));

      await expect(volumeService.recordNewVolumeImage('fluxapp1', '/mnt/data/img', 'u-1'))
        .to.be.rejectedWith('mongo unavailable');
    });
  });

  describe('getComponentAppIdsFromVolumeFiles tests', () => {
    // This list IS the component set for an app whose specification cannot be
    // decrypted, so a short one is indistinguishable from an app with fewer
    // components and every decision made from it is silently wrong.
    it('says the list is short when the mount table cannot be read, and still answers', async () => {
      deviceHelperStub.listMountedFilesystems.rejects(new Error('findmnt failed'));
      fsStub.promises.readdir.resolves([]);
      fsStub.promises.readdir.withArgs(APP_VOLUMES).resolves(['fluxweb_myappFLUXFSVOL']);

      const result = await volumeService.getComponentAppIdsFromVolumeFiles('myapp');

      // what it did find is still usable - the caller mounts these
      expect(result.appIds).to.deep.equal(['fluxweb_myapp']);
      expect(result.conclusive).to.be.false;
    });

    it('is not made short by a search root that is a file', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sda2[/var/lib/docker/containers/abc/hostname]', target: '/etc/hostname', fstype: 'ext4' },
      ]);
      fsStub.promises.readdir.resolves([]);
      fsStub.promises.readdir.withArgs('/etc/hostname')
        .rejects(Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }));

      const result = await volumeService.getComponentAppIdsFromVolumeFiles('myapp');

      expect(result.conclusive).to.be.true;
    });

    it('says the list is short when a searched directory cannot be read', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      fsStub.promises.readdir.resolves([]);
      fsStub.promises.readdir.withArgs('/dat').rejects(Object.assign(new Error('EIO'), { code: 'EIO' }));

      const result = await volumeService.getComponentAppIdsFromVolumeFiles('myapp');

      expect(result.conclusive).to.be.false;
    });

    it('answers from every eligible mount when the table reads', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      fsStub.promises.readdir.resolves([]);
      fsStub.promises.readdir.withArgs('/dat').resolves(['fluxweb_myappFLUXFSVOL', 'unrelated']);

      const result = await volumeService.getComponentAppIdsFromVolumeFiles('myapp');

      expect(result.appIds).to.deep.equal(['fluxweb_myapp']);
      // a directory that is simply absent is not a short search
      expect(result.conclusive).to.be.true;
    });
  });

  describe('resizing a volume in place', () => {
    const GIB = 1024 ** 3;
    const IMAGE = '/dat/fluxweb_appFLUXFSVOL';
    const MOUNT = `${APPS_FOLDER}fluxweb_app`;
    const mountinfo = `36 25 7:2 / ${MOUNT.replace(/\/$/, '')} rw,nosuid,nodev - ext4 /dev/loop2 rw\n`;
    const commands = () => serviceHelperStub.runCommand.getCalls().map((call) => [call.args[0], ...(call.args[1].params || [])]);

    beforeEach(() => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: IMAGE });
      fsStub.promises.access.resolves();
      fsStub.promises.stat.withArgs(IMAGE).resolves({ size: 5 * GIB, isDirectory: () => false });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo').resolves(mountinfo);
      fsStub.promises.statfs = sinon.stub();
      // the disk holding the image: 100 GB free
      fsStub.promises.statfs.withArgs('/dat').resolves({ bavail: 100 * 1024, bsize: 1024 * 1024 });
      // the volume: 5 GB of 1 KiB blocks, 1 GB of them used
      fsStub.promises.statfs.withArgs(MOUNT).resolves({ blocks: 5 * 1024 * 1024, bfree: 4 * 1024 * 1024, bsize: 1024 });
    });

    describe('checkResize', () => {
      it('takes the size it has', async () => {
        expect(await volumeService.checkResize('fluxweb_app', 5)).to.deep.equal({ fits: true, refusal: null });
      });

      it('grows onto a disk with room for it and the system reserve', async () => {
        expect(await volumeService.checkResize('fluxweb_app', 50)).to.deep.equal({ fits: true, refusal: null });
      });

      it('does not grow onto a disk without room for it and the system reserve', async () => {
        const { fits, refusal } = await volumeService.checkResize('fluxweb_app', 90);

        expect(fits).to.equal(false);
        expect(refusal).to.match(/has 100\.0 GB free, too little to grow it to 90 GB/);
      });

      it('shrinks to a size that holds what it holds, with headroom', async () => {
        expect(await volumeService.checkResize('fluxweb_app', 2)).to.deep.equal({ fits: true, refusal: null });
      });

      it('does not shrink to a size that does not hold what it holds with headroom', async () => {
        const { fits, refusal } = await volumeService.checkResize('fluxweb_app', 1);

        expect(fits).to.equal(false);
        expect(refusal).to.equal('the volume of fluxweb_app holds 1.0 GB, more than fits in 1 GB');
      });

      it('does not shrink a volume that is not mounted, as what it holds cannot be measured', async () => {
        fsStub.promises.readFile.withArgs('/proc/self/mountinfo').resolves('');

        const { fits, refusal } = await volumeService.checkResize('fluxweb_app', 2);

        expect(fits).to.equal(false);
        expect(refusal).to.match(/is not mounted/);
      });

      it('does not resize a volume it cannot find', async () => {
        appsRuntimeStateStub.getVolumeImage.resolves(null);
        fsStub.promises.access.rejects(enoent());

        expect(await volumeService.checkResize('fluxweb_app', 10)).to.deep.equal({ fits: false, refusal: 'the volume of fluxweb_app could not be found' });
      });
    });

    describe('resizeVolume', () => {
      it('grows the image and the filesystem while it is mounted', async () => {
        expect(await volumeService.resizeVolume('fluxweb_app', 10)).to.equal('grown');

        expect(commands()).to.deep.equal([
          ['fallocate', '-l', '10G', IMAGE],
          ['losetup', '-c', '/dev/loop2'],
          ['resize2fs', '/dev/loop2'],
        ]);
        const resize = serviceHelperStub.runCommand.getCalls().find((call) => call.args[0] === 'resize2fs');
        expect(resize.args[1]).to.include({ runAsRoot: true, hostMountNamespace: true });
      });

      it('shrinks it unmounted, checked first, and mounts it again with its options', async () => {
        expect(await volumeService.resizeVolume('fluxweb_app', 3)).to.equal('shrunk');

        expect(commands()).to.deep.equal([
          ['umount', MOUNT],
          ['losetup', '-j', IMAGE],
          ['e2fsck', '-f', '-p', LOOP],
          ['resize2fs', LOOP, '3G'],
          ['truncate', '-s', '3G', IMAGE],
          ['mount', '-o', 'loop,nosuid,nodev', IMAGE, MOUNT],
        ]);
      });

      it('does not shrink a filesystem something still holds once it is unmounted, and mounts it again', async () => {
        serviceHelperStub.runCommand.callsFake(async (command) => ({
          error: null, stdout: command === 'losetup' ? `/dev/loop7: []: (${IMAGE})\n` : '', stderr: '',
        }));

        await expect(volumeService.resizeVolume('fluxweb_app', 3)).to.be.rejectedWith(/still in use after it was unmounted/);

        const ran = commands().map(([command]) => command);
        expect(ran).to.not.include('e2fsck');
        expect(ran).to.not.include('resize2fs');
        expect(ran[ran.length - 1]).to.equal('mount');
      });

      it('goes on when the check corrected the filesystem', async () => {
        serviceHelperStub.runCommand.callsFake(async (command) => ({
          error: command === 'e2fsck' ? Object.assign(new Error('corrected'), { code: 1 }) : null, stdout: '', stderr: '',
        }));

        expect(await volumeService.resizeVolume('fluxweb_app', 3)).to.equal('shrunk');
      });

      it('mounts it again at its old size, holding what it held, when it does not shrink', async () => {
        serviceHelperStub.runCommand.callsFake(async (command) => ({
          error: command === 'resize2fs' ? new Error('New size smaller than minimum') : null, stdout: '', stderr: '',
        }));

        await expect(volumeService.resizeVolume('fluxweb_app', 3)).to.be.rejectedWith(/does not shrink to 3 GB/);

        const ran = commands().map(([command]) => command);
        expect(ran).to.not.include('truncate');
        expect(ran[ran.length - 1]).to.equal('mount');
      });

      it('records the shrink before it unmounts the volume, and clears the record once the filesystem is whole', async () => {
        await volumeService.resizeVolume('fluxweb_app', 3);

        const [umount] = callsFor('umount');
        const [truncate] = callsFor('truncate');
        expect(appsRuntimeStateStub.setShrinkingInPlace.firstCall.args).to.deep.equal(['fluxweb_app', true]);
        expect(appsRuntimeStateStub.setShrinkingInPlace.firstCall.calledBefore(umount)).to.equal(true);
        expect(appsRuntimeStateStub.setShrinkingInPlace.secondCall.args).to.deep.equal(['fluxweb_app', false]);
        expect(appsRuntimeStateStub.setShrinkingInPlace.secondCall.calledAfter(truncate)).to.equal(true);
      });

      it('does not unmount a volume whose shrink cannot be recorded', async () => {
        appsRuntimeStateStub.setShrinkingInPlace.rejects(new Error('database down'));

        await expect(volumeService.resizeVolume('fluxweb_app', 3)).to.be.rejectedWith(/database down/);

        expect(callsFor('umount')).to.have.lengthOf(0);
      });

      it('lets nothing else mount the volume while it is unmounted to shrink', async () => {
        dockerServiceStub.getAppIdentifier.returns('fluxweb_app');
        let meanwhile;
        serviceHelperStub.runCommand.callsFake(async (command) => {
          if (command === 'umount') fsStub.promises.readFile.withArgs('/proc/self/mountinfo').resolves('');
          if (command === 'resize2fs') meanwhile = await volumeService.ensureAppVolumeMounted('web_app');
          return { error: null, stdout: '', stderr: '' };
        });

        await volumeService.resizeVolume('fluxweb_app', 3);

        expect(meanwhile).to.deep.equal({ mounted: false, reason: 'volume_reshaping' });
        expect(callsFor('mount')).to.have.lengthOf(1);
      });

      it('keeps the record and leaves the volume unmounted when a resize that failed leaves a filesystem that does not check clean', async () => {
        let checks = 0;
        serviceHelperStub.runCommand.callsFake(async (command) => {
          if (command === 'e2fsck') checks += 1;
          let error = null;
          if (command === 'resize2fs') error = new Error('Input/output error');
          if (command === 'e2fsck' && checks === 2) error = Object.assign(new Error('UNEXPECTED INCONSISTENCY'), { code: 4 });
          return { error, stdout: '', stderr: '' };
        });

        await expect(volumeService.resizeVolume('fluxweb_app', 3)).to.be.rejectedWith(/does not shrink to 3 GB/);

        expect(callsFor('mount')).to.have.lengthOf(0);
        sinon.assert.neverCalledWith(appsRuntimeStateStub.setShrinkingInPlace, 'fluxweb_app', false);
      });

      [['grown', 10], ['shrunk', 3]].forEach(([how, size]) => {
        ['before', 'during'].forEach((came) => {
          it(`is mounted by nothing else while it is ${how}, for a caller that came ${came} it`, async () => {
            const until = async (ready) => {
              for (let i = 0; i < 500 && !ready(); i += 1) await new Promise((resolve) => { setImmediate(resolve); }); // eslint-disable-line no-await-in-loop
              expect(Boolean(ready()), 'the case got as far as it needs').to.equal(true);
            };
            let finish;
            let release;
            let mountsDuring = 0;
            dockerServiceStub.getAppIdentifier.returns('fluxweb_app');
            fsStub.promises.readFile.withArgs('/proc/self/mountinfo').resolves('');
            fsStub.promises.readdir.resolves([]);
            if (came === 'before') fsStub.promises.readdir.onFirstCall().callsFake(() => new Promise((resolve) => { release = () => resolve([]); }));
            const refused = { error: new Error('refused'), stdout: '', stderr: '' };
            serviceHelperStub.runCommand.callsFake(async (command) => {
              if (command === 'mountpoint') return refused;
              if (command === 'mount' && finish) mountsDuring += 1;
              if (command === 'pgrep') return { error: Object.assign(new Error('none'), { code: 1 }), stdout: '', stderr: '' };
              if (command === 'resize2fs') {
                await new Promise((resolve) => { finish = resolve; });
                finish = null;
              }
              return { error: null, stdout: '', stderr: '' };
            });
            let caller;
            if (came === 'before') {
              caller = volumeService.ensureAppVolumeMounted('web_app');
              await until(() => release);
            }
            const resize = volumeService.resizeVolume('fluxweb_app', size);
            if (came === 'before') release();
            await until(() => finish);
            const during = await volumeService.ensureAppVolumeMounted('web_app');
            await caller;
            finish();
            await resize;
            expect(during).to.deep.equal({ mounted: false, reason: 'volume_reshaping' });
            expect(mountsDuring).to.equal(0);
          });
        });
      });

      it('is given all the time it takes', async () => {
        const streamed = sinon.spy(serviceHelperStub, 'runStreamingCommand');
        await volumeService.resizeVolume('fluxweb_app', 3);
        expect(streamed.getCalls().map(({ args: [command] }) => command)).to.deep.equal(['e2fsck', 'resize2fs']);
        streamed.getCalls().forEach(({ args: [, options] }) => expect(options).to.not.have.any.keys('timeout', 'idleTimeout'));

        await volumeService.resizeVolume('fluxweb_app', 10);
        expect(callsFor('resize2fs').at(-1).args[1]).to.include({ timeout: 0 });
      });

      ['e2fsck', 'resize2fs'].forEach((during) => {
        it(`is stopped by its signal during ${during}, and leaves the volume unmounted and recorded as shrinking`, async () => {
          const removal = new AbortController();
          const reason = new Error('the app is being removed');
          serviceHelperStub.runCommand.callsFake(async (command, options) => {
            if (command === during) removal.abort(reason);
            if (['e2fsck', 'resize2fs'].includes(command)) expect(options.signal.aborted, `whether ${command} is stopped`).to.equal(command === during);
            return { error: command === during ? reason : null, stdout: '', stderr: '' };
          });

          const failure = await volumeService.resizeVolume('fluxweb_app', 3, removal.signal).catch((error) => error);

          expect(failure).to.equal(reason);
          expect(callsFor('mount')).to.have.lengthOf(0);
          expect(callsFor('truncate')).to.have.lengthOf(0);
          sinon.assert.neverCalledWith(appsRuntimeStateStub.setShrinkingInPlace, 'fluxweb_app', false);
        });

        it(`is stopped by its signal during ${during} of a volume that grows unmounted`, async () => {
          const removal = new AbortController();
          const reason = new Error('the app is being removed');
          fsStub.promises.readFile.withArgs('/proc/self/mountinfo').resolves('');
          serviceHelperStub.runCommand.callsFake(async (command, options) => {
            if (command === during) removal.abort(reason);
            if (['e2fsck', 'resize2fs'].includes(command)) expect(options.signal.aborted, `whether ${command} is stopped`).to.equal(command === during);
            return { error: command === during ? reason : null, stdout: '', stderr: '' };
          });

          expect(await volumeService.resizeVolume('fluxweb_app', 10, removal.signal).catch((error) => error)).to.equal(reason);
        });
      });

      it('brings the filesystem to the size its image has, which a resize cut short leaves behind', async () => {
        expect(await volumeService.resizeVolume('fluxweb_app', 5)).to.equal('unchanged');

        expect(commands().map(([command]) => command)).to.deep.equal(['fallocate', 'losetup', 'resize2fs']);
        serviceHelperStub.runCommand.callsFake(async (command) => ({
          error: command === 'resize2fs' ? new Error('no space') : null, stdout: '', stderr: '',
        }));
        await expect(volumeService.resizeVolume('fluxweb_app', 5)).to.be.rejectedWith(/could not be grown/);
      });
    });
  });

  describe('shrinking a volume by copying it into a smaller one', () => {
    const GIB = 1024 ** 3;
    const IMAGE = '/dat/fluxweb_appFLUXFSVOL';
    const COPY = `${IMAGE}.shrink`;
    const MOUNT = `${APPS_FOLDER}fluxweb_app`;
    const COPY_MOUNT = '/test/flux/volumeshrink/fluxweb_app.shrink';
    const commands = () => serviceHelperStub.runCommand.getCalls().map((call) => [call.args[0], ...(call.args[1].params || [])]);
    let mounted;

    beforeEach(() => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: IMAGE, fsUuid: 'old-uuid' });
      fsStub.promises.access.resolves();
      fsStub.promises.stat.withArgs(IMAGE).resolves({ size: 20 * GIB, isDirectory: () => false });
      fsStub.promises.statfs = sinon.stub();
      // the disk holding the image: 100 GB free
      fsStub.promises.statfs.withArgs('/dat').resolves({ bavail: 100 * 1024, bsize: 1024 * 1024 });
      // the volume: 20 GB of 1 KiB blocks, 4 GB of them used
      fsStub.promises.statfs.withArgs(MOUNT).resolves({ blocks: 20 * 1024 * 1024, bfree: 16 * 1024 * 1024, bsize: 1024 });
      // The mount table follows the mounts and unmounts the code makes.
      mounted = new Set([MOUNT]);
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo').callsFake(async () => mountinfoWith(...mounted));
      serviceHelperStub.runCommand.callsFake(async (command, { params = [] } = {}) => {
        if (command === 'umount') mounted.delete(params[0]);
        if (command === 'mount') mounted.add(params[params.length - 1]);
        return { error: null, stdout: '', stderr: '' };
      });
    });

    describe('shrinkPlan', () => {
      it('copies a volume whose data fits the new size with headroom, onto a disk with room for the data again', async () => {
        expect(await volumeService.shrinkPlan('fluxweb_app', 10)).to.deep.equal({
          image: IMAGE, fits: true, room: true, refusal: null,
        });
      });

      it('does not shrink one whose data does not fit the new size with headroom', async () => {
        const plan = await volumeService.shrinkPlan('fluxweb_app', 4);

        expect(plan).to.include({ fits: false, room: false });
        expect(plan.refusal).to.equal('the volume of fluxweb_app holds 4.0 GB, more than fits in 4 GB');
      });

      it('has no room for a copy on a disk without the data and the system reserve free', async () => {
        fsStub.promises.statfs.withArgs('/dat').resolves({ bavail: 23 * 1024, bsize: 1024 * 1024 });

        const plan = await volumeService.shrinkPlan('fluxweb_app', 10);

        expect(plan).to.include({ fits: true, room: false });
        expect(plan.refusal).to.match(/has 23\.0 GB free, too little for a copy of the 4\.0 GB it holds/);
      });

      it('cannot measure a volume that is not mounted', async () => {
        mounted.clear();

        const plan = await volumeService.shrinkPlan('fluxweb_app', 10);

        expect(plan).to.include({ fits: false, room: false });
        expect(plan.refusal).to.match(/is not mounted/);
      });
    });

    describe('makeShrinkCopy', () => {
      it('removes an earlier copy, makes the smaller image beside the volume\'s and mounts it outside the apps folder', async () => {
        mounted.add(COPY_MOUNT);

        const copy = await volumeService.makeShrinkCopy('fluxweb_app', IMAGE, 10);

        expect(copy.image).to.equal(COPY);
        expect(copy.mountPoint).to.equal(COPY_MOUNT);
        expect(copy.fsUuid).to.match(/^[0-9a-f-]{36}$/);
        const ran = commands();
        const firstMake = ran.findIndex(([command]) => command === 'fallocate');
        expect(ran.slice(0, firstMake).map(([command]) => command)).to.include.members(['umount', 'rm']);
        expect(ran.slice(firstMake)).to.deep.include.ordered.members([
          ['fallocate', '-l', '10G', COPY],
          ['mke2fs', '-t', 'ext4', '-q', '-F', '-U', copy.fsUuid, COPY],
          ['mkdir', '-p', COPY_MOUNT],
          ['mount', '-o', 'loop,nosuid,nodev', COPY, COPY_MOUNT],
        ]);
        const mount = serviceHelperStub.runCommand.getCalls().find((call) => call.args[0] === 'mount');
        expect(mount.args[1]).to.include({ runAsRoot: true, hostMountNamespace: true });
      });

      it('leaves nothing when the image cannot be made', async () => {
        serviceHelperStub.runCommand.callsFake(async (command) => ({ error: command === 'mke2fs' ? new Error('no space') : null, stdout: '', stderr: '' }));

        await expect(volumeService.makeShrinkCopy('fluxweb_app', IMAGE, 10)).to.be.rejectedWith(/could not be made: no space/);

        const removals = callsFor('rm').map((call) => call.args[1].params);
        expect(removals.length).to.equal(2);
        expect(removals[1]).to.include(COPY);
      });
    });

    describe('swapInShrinkCopy', () => {
      const copy = { image: COPY, mountPoint: COPY_MOUNT, fsUuid: 'new-uuid' };

      beforeEach(() => { mounted.add(COPY_MOUNT); });

      it('unmounts both, records the intent, renames the copy over the image, records it and mounts it', async () => {
        serviceHelperStub.runCommand.withArgs('findmnt').resolves({ error: null, stdout: '{"filesystems":[{"source":"/dev/sda1","uuid":"dat-uuid"}]}', stderr: '' });

        await volumeService.swapInShrinkCopy('fluxweb_app', IMAGE, copy);

        expect(commands()).to.deep.equal([
          ['sync'],
          ['umount', COPY_MOUNT],
          ['umount', MOUNT],
          ['losetup', '-j', IMAGE],
          ['mv', '-f', COPY, IMAGE],
          ['findmnt', '--json', '--output', 'SOURCE,UUID', '--target', IMAGE],
          ['rmdir', COPY_MOUNT],
          ['mount', '-o', 'loop,nosuid,nodev', IMAGE, MOUNT],
        ]);
        expect(appsRuntimeStateStub.setShrinkIntent.calledOnceWith('fluxweb_app', 'new-uuid')).to.equal(true);
        expect(appsRuntimeStateStub.setShrinkIntent.calledBefore(serviceHelperStub.runCommand.withArgs('mv'))).to.equal(true);
        sinon.assert.calledOnceWithExactly(appsRuntimeStateStub.setVolumeImage, 'fluxweb_app', IMAGE, 'new-uuid', 'dat-uuid');
        expect(serviceHelperStub.runCommand.withArgs('mv').calledBefore(appsRuntimeStateStub.setVolumeImage)).to.equal(true);
      });

      it('settles the top folder of the copy once it is mounted, and leaves one that could not be to the next look', async () => {
        await volumeService.swapInShrinkCopy('fluxweb_app', IMAGE, copy);
        sinon.assert.calledOnceWithExactly(topLevelStub.settleTopLevel, MOUNT);
        expect(topLevelStub.settleTopLevel.calledAfter(serviceHelperStub.runCommand.withArgs('mount'))).to.equal(true);

        mounted.add(COPY_MOUNT);
        topLevelStub.settleTopLevel.rejects(new Error('The top folder of fluxweb_app could not be fixed'));
        await volumeService.swapInShrinkCopy('fluxweb_app', IMAGE, copy);
      });

      it('lets nothing else mount the volume from its unmount until the copy is in place', async () => {
        dockerServiceStub.getAppIdentifier.returns('fluxweb_app');
        const meanwhile = [];
        serviceHelperStub.runCommand.callsFake(async (command) => {
          if (command === 'mv') meanwhile.push(await volumeService.ensureAppVolumeMounted('web_app'));
          return { error: null, stdout: '', stderr: '' };
        });

        await volumeService.swapInShrinkCopy('fluxweb_app', IMAGE, copy).catch(() => {});

        expect(meanwhile).to.deep.equal([{ mounted: false, reason: 'volume_reshaping' }]);
      });

      it('puts nothing in place over a filesystem something still holds, and mounts the volume again', async () => {
        serviceHelperStub.runCommand.withArgs('losetup').resolves({ error: null, stdout: `/dev/loop7: []: (${IMAGE})\n`, stderr: '' });

        await expect(volumeService.swapInShrinkCopy('fluxweb_app', IMAGE, copy)).to.be.rejectedWith(/still in use after it was unmounted/);

        expect(appsRuntimeStateStub.setShrinkIntent.called).to.equal(false);
        expect(callsFor('mv')).to.have.length(0);
        expect(mounted.has(MOUNT)).to.equal(true);
      });

      it('renames nothing when the intent cannot be recorded, and mounts the volume again', async () => {
        appsRuntimeStateStub.setShrinkIntent.rejects(new Error('database down'));

        await expect(volumeService.swapInShrinkCopy('fluxweb_app', IMAGE, copy)).to.be.rejectedWith('database down');

        expect(callsFor('mv')).to.have.length(0);
        expect(mounted.has(MOUNT)).to.equal(true);
      });

      it('clears the intent and mounts the volume again when the rename fails', async () => {
        serviceHelperStub.runCommand.withArgs('mv').resolves({ error: new Error('EXDEV'), stdout: '', stderr: '' });

        await expect(volumeService.swapInShrinkCopy('fluxweb_app', IMAGE, copy)).to.be.rejectedWith(/could not be put in its place: EXDEV/);

        expect(appsRuntimeStateStub.setShrinkIntent.secondCall.args).to.deep.equal(['fluxweb_app', null]);
        expect(appsRuntimeStateStub.setVolumeImage.called).to.equal(false);
        expect(mounted.has(MOUNT)).to.equal(true);
      });
    });

    describe('resolveShrinkIntent', () => {
      const blkid = (uuid) => serviceHelperStub.runCommand.withArgs('blkid').resolves({ error: null, stdout: `${uuid}\n`, stderr: '' });

      it('records the copy when the image carries its UUID: the rename ran', async () => {
        appsRuntimeStateStub.getShrinkIntent.resolves('new-uuid');
        blkid('new-uuid');

        await volumeService.resolveShrinkIntent('fluxweb_app');

        expect(appsRuntimeStateStub.setVolumeImage.calledOnceWith('fluxweb_app', IMAGE, 'new-uuid')).to.equal(true);
      });

      it('clears the intent when the image still carries the recorded UUID: the rename did not run', async () => {
        appsRuntimeStateStub.getShrinkIntent.resolves('new-uuid');
        blkid('old-uuid');

        await volumeService.resolveShrinkIntent('fluxweb_app');

        expect(appsRuntimeStateStub.setShrinkIntent.calledOnceWith('fluxweb_app', null)).to.equal(true);
        expect(appsRuntimeStateStub.setVolumeImage.called).to.equal(false);
      });

      it('decides nothing when the image carries neither, leaving the mount\'s own check to refuse it', async () => {
        appsRuntimeStateStub.getShrinkIntent.resolves('new-uuid');
        blkid('someone-elses');

        await volumeService.resolveShrinkIntent('fluxweb_app');

        expect(appsRuntimeStateStub.setShrinkIntent.called).to.equal(false);
        expect(appsRuntimeStateStub.setVolumeImage.called).to.equal(false);
      });

      it('asks nothing when no shrink was under way', async () => {
        await volumeService.resolveShrinkIntent('fluxweb_app');

        expect(callsFor('blkid')).to.have.length(0);
      });

      it('runs before a volume is mounted', async () => {
        dockerServiceStub.getAppIdentifier.returns('fluxweb_app');
        appsRuntimeStateStub.getShrinkIntent.resolves('new-uuid');
        blkid('new-uuid');
        mounted.clear();
        serviceHelperStub.runCommand.withArgs('findmnt').resolves({ error: null, stdout: '{"filesystems":[{"source":"/dev/sda1","uuid":"dat-uuid"}]}', stderr: '' });

        await volumeService.ensureAppVolumeMounted('web_app');

        expect(appsRuntimeStateStub.setVolumeImage.firstCall.args).to.deep.equal(['fluxweb_app', IMAGE, 'new-uuid', 'dat-uuid']);
        expect(appsRuntimeStateStub.setVolumeImage.calledBefore(serviceHelperStub.runCommand.withArgs('mount'))).to.equal(true);
      });
    });

    describe('removeShrinkLeftovers', () => {
      it('unmounts every copy mount, removes the empty mount points and every copy beside an image, never an image', async () => {
        deviceHelperStub.listMountedFilesystems.resolves([
          { source: '/dev/loop9', target: '/test/flux/volumeshrink/fluxweb_app.shrink', fstype: 'ext4' },
          { source: '/dev/sdb1', target: '/dat', fstype: 'ext4' },
        ]);
        fsStub.promises.readdir.withArgs('/test/flux/volumeshrink').resolves(['fluxweb_app.shrink', 'fluxdb_app.shrink']);
        fsStub.promises.readdir.withArgs('/dat').resolves(['fluxweb_appFLUXFSVOL', 'fluxweb_appFLUXFSVOL.shrink', 'other']);

        expect(await volumeService.removeShrinkLeftovers()).to.equal(1);

        expect(callsFor('umount').map((call) => call.args[1].params)).to.deep.equal([['/test/flux/volumeshrink/fluxweb_app.shrink']]);
        expect(callsFor('rmdir').map((call) => call.args[1].params)).to.deep.equal([[
          '/test/flux/volumeshrink/fluxweb_app.shrink', '/test/flux/volumeshrink/fluxdb_app.shrink']]);
        expect(callsFor('rm').map((call) => call.args[1].params)).to.deep.equal([['-f', '/dat/fluxweb_appFLUXFSVOL.shrink']]);
      });
    });

    describe('removeShrinkCopy', () => {
      it('unmounts the copy, removes it beside the recorded image and every place an image can be, and its mount point; never the image', async () => {
        mounted.add(COPY_MOUNT);
        deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sdb1', target: '/mnt/disk2', fstype: 'ext4' }]);

        await volumeService.removeShrinkCopy('fluxweb_app');

        expect(callsFor('umount').map((call) => call.args[1].params)).to.deep.equal([[COPY_MOUNT]]);
        const removed = callsFor('rm')[0].args[1].params.filter((param) => param !== '-f');
        expect(removed).to.have.members([APP_VOLUMES, LEGACY_APP_VOLUMES, '/dat', '/mnt/disk2'].map((dir) => `${dir}/fluxweb_appFLUXFSVOL.shrink`));
        expect(removed).to.not.include(IMAGE);
        expect(callsFor('rmdir').map((call) => call.args[1].params)).to.deep.equal([[COPY_MOUNT]]);
      });
    });
  });

  // An image this node recorded on a filesystem that is not mounted has not been
  // ruled out: the disk may not be up yet, and a rebuild over it would abandon it.
  describe('the host filesystem an image was recorded on', () => {
    const recordedOnDisk2 = { path: '/mnt/disk2/fluxapp1FLUXFSVOL', fsUuid: 'image-uuid', hostFilesystem: 'disk2-uuid' };

    it('does not rule an image out while that filesystem is not mounted', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves(recordedOnDisk2);
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat', uuid: 'dat-uuid' }]);
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.path).to.equal(null);
      expect(result.conclusive).to.equal(false);
      expect(result.blocked).to.equal('host_filesystem_absent');
    });

    it('rules it out once that filesystem is mounted and the image is not on it', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves(recordedOnDisk2);
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sdb1', target: '/mnt/disk2', uuid: 'disk2-uuid' }]);
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.path).to.equal(null);
      expect(result.conclusive).to.equal(true);
    });

    it('knows a filesystem with no UUID by its name', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ ...recordedOnDisk2, hostFilesystem: 'tank/apps' });
      deviceHelperStub.listMountedFilesystems.resolves([{ source: 'rpool/ROOT', target: '/dat', uuid: null }]);
      fsStub.promises.access.rejects(enoent());
      expect((await volumeService.getVolumeFilePath('fluxapp1')).blocked).to.equal('host_filesystem_absent');

      deviceHelperStub.listMountedFilesystems.resolves([{ source: 'tank/apps', target: '/mnt/disk2', uuid: null }]);
      expect((await volumeService.getVolumeFilePath('fluxapp1')).conclusive).to.equal(true);
    });

    it('records a dataset by its name, and no device path nor what could not be read', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: 'image-uuid', hostFilesystem: null });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8').resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8').resolves('/mnt/data/fluxapp1FLUXFSVOL\n');
      const answers = [
        { error: new Error('findmnt failed'), stdout: '' },
        { error: null, stdout: 'not json' },
        { error: null, stdout: '{"filesystems":[{"source":"/dev/sdb1","uuid":null}]}' },
        { error: null, stdout: '{"filesystems":[{"source":"tank/apps[/fluxos]","uuid":null}]}' },
      ];
      dispatchRunCommand({ findmnt: async () => answers.shift() });
      for (let check = 1; check <= 3; check += 1) await volumeService.ensureAppVolumeMounted('app1'); // eslint-disable-line no-await-in-loop
      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeHostFilesystem);

      await volumeService.ensureAppVolumeMounted('app1');
      sinon.assert.calledOnceWithExactly(appsRuntimeStateStub.setVolumeHostFilesystem, 'fluxapp1', 'tank/apps');
    });

    it('records the filesystem alone of an image it mounts whose record does not name it', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'image-uuid', hostFilesystem: null });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'image-uuid\n', stderr: '' }),
        findmnt: async () => ({ error: null, stdout: '{"filesystems":[{"source":"/dev/sda1","uuid":"dat-uuid"}]}', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      expect((await volumeService.ensureAppVolumeMounted('app1')).mounted).to.equal(true);

      sinon.assert.calledOnceWithExactly(appsRuntimeStateStub.setVolumeHostFilesystem, 'fluxapp1', 'dat-uuid');
      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });

    it('names no filesystem for a volume mounted from another image than the one recorded', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: 'image-uuid', hostFilesystem: null });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8').resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8').resolves('/elsewhere/fluxapp1FLUXFSVOL\n');
      dispatchRunCommand({ findmnt: async () => ({ error: null, stdout: '{"filesystems":[{"source":"/dev/sda1","uuid":"dat-uuid"}]}', stderr: '' }) });
      await volumeService.ensureAppVolumeMounted('app1');
      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeHostFilesystem);
    });

    it('rules it out as before for a record that names no filesystem', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/disk2/fluxapp1FLUXFSVOL', fsUuid: 'image-uuid', hostFilesystem: null });
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.conclusive).to.equal(true);
    });

    it('reports a volume as not mounted for the host, not as gone', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves(recordedOnDisk2);
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat', uuid: 'dat-uuid' }]);
      dispatchRunCommand({ mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }) });
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'host_filesystem_absent' });
    });

    it('records the filesystem an image is on when it records the image', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves(null);
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat', uuid: 'dat-uuid' }]);
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'found-uuid\n', stderr: '' }),
        findmnt: async () => ({ error: null, stdout: '{"filesystems":[{"source":"/dev/sda1","uuid":"dat-uuid"}]}', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.calledWith(appsRuntimeStateStub.setVolumeImage, 'fluxapp1', '/dat/fluxapp1FLUXFSVOL', 'found-uuid', 'dat-uuid');
    });

    it('records the filesystem alone of a mounted image whose record does not name it', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: 'image-uuid', hostFilesystem: null });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/backing_file', 'utf8')
        .resolves('/mnt/data/fluxapp1FLUXFSVOL\n');
      dispatchRunCommand({
        blkid: async () => ({ error: null, stdout: 'image-uuid\n', stderr: '' }),
        findmnt: async () => ({ error: null, stdout: '{"filesystems":[{"source":"/dev/sda1","uuid":"data-uuid"}]}', stderr: '' }),
      });

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.calledOnceWithExactly(appsRuntimeStateStub.setVolumeHostFilesystem, 'fluxapp1', 'data-uuid');
      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });

    it('leaves a mounted image\'s record alone once it names the filesystem', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: 'image-uuid', hostFilesystem: 'data-uuid' });
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });
  });

  describe('getVolumeFilePath tests', () => {
    it('should find the image at the root of an eligible host volume', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sda1', target: '/dat' },
        { source: 'tmpfs', target: '/run' },
      ]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');
      expect(result.path).to.equal('/dat/fluxapp1FLUXFSVOL');
    });

    it('should not look for images at the root filesystem itself', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/' }]);
      fsStub.promises.access.rejects(enoent());

      await volumeService.getVolumeFilePath('fluxapp1');
      const checked = fsStub.promises.access.getCalls().map((c) => c.args[0]);
      expect(checked).to.not.include('/fluxapp1FLUXFSVOL');
    });

    it('should find the image in the appvolumes directory', async () => {
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`).resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');
      expect(result.path).to.equal(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`);
    });

    it('should find an image left at the legacy glued appvolumes location', async () => {
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs(`${LEGACY_APP_VOLUMES}/fluxapp1FLUXFSVOL`).resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');
      expect(result.path).to.equal(`${LEGACY_APP_VOLUMES}/fluxapp1FLUXFSVOL`);
    });

    // Which of two images answers is decided by the candidate order alone, and
    // the one that answers is recorded and never searched for again. The other
    // is named here or nowhere.
    it('names an image sitting behind the one it answers with', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`).resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.path, 'a mount outranked a directory only this node can write into').to.equal(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`);
      const warned = logStub.warn.getCalls().map((c) => c.args[0]).join('\n');
      expect(warned, 'the image left behind went unnamed').to.include('/dat/fluxapp1FLUXFSVOL');
      expect(warned).to.include(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`);
    });

    it('says nothing about a second image when there is only one', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.path, 'no image was found, so saying nothing about a second proves nothing').to.equal('/dat/fluxapp1FLUXFSVOL');
      const warned = logStub.warn.getCalls().map((c) => c.args[0]).join('\n');
      expect(warned).to.not.include('is the one being used');
    });

    it('should return null when the image exists nowhere', async () => {
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.getVolumeFilePath('fluxapp1');
      expect(result.path).to.be.null;
      // every location was searched, so the null means the image is gone
      expect(result.conclusive).to.be.true;
    });

    // A search that could not cover the host mounts has not established that
    // the image is absent, only that it is not in the two places left to look.
    it('does not call an image absent when the mount table could not be read', async () => {
      deviceHelperStub.listMountedFilesystems.rejects(new Error('findmnt failed'));
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.getVolumeFilePath('fluxapp1');
      expect(result.path).to.be.null;
      expect(result.conclusive).to.be.false;
    });

    // ENOENT is the only answer that means the image is not here. A disk
    // answering EIO, or a directory that denies the lookup, has ruled nothing
    // out - and calling it absent is how a failing disk becomes a tampering
    // event against the operator.
    it('does not call an image absent when a candidate path could not be read', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').rejects(Object.assign(new Error('EIO'), { code: 'EIO' }));

      const result = await volumeService.getVolumeFilePath('fluxapp1');
      expect(result.path).to.be.null;
      expect(result.conclusive).to.be.false;
    });

    // A mount can be a FILE: docker binds /etc/hostname and its siblings off
    // the host disk wherever FluxOS runs in a container, and those are search
    // roots. Nothing can exist beneath them, so that is an answer - reading it
    // as "could not look" leaves every search on such a node inconclusive and
    // silences the missing-image signal for good.
    it('counts a search root that is a file as a definite absence', async () => {
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sda2[/var/lib/docker/containers/abc/hostname]', target: '/etc/hostname', fstype: 'ext4' },
        { source: '/dev/sda2[/var/lib/docker/volumes/appdata/_data]', target: '/mnt/appdata', fstype: 'ext4' },
      ]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/etc/hostname/fluxapp1FLUXFSVOL')
        .rejects(Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }));

      const result = await volumeService.getVolumeFilePath('fluxapp1');

      expect(result.path).to.be.null;
      expect(result.conclusive, 'a file mount left the search unable to say the image is gone').to.be.true;
      expect(result.blocked).to.be.null;
    });

    it('settles the question when the image turns up despite an unreadable mount table', async () => {
      deviceHelperStub.listMountedFilesystems.rejects(new Error('findmnt failed'));
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`).resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');
      expect(result.path).to.equal(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`);
      expect(result.conclusive).to.be.true;
    });

    it('should still check appvolumes locations when the mount table cannot be read', async () => {
      deviceHelperStub.listMountedFilesystems.rejects(new Error('findmnt failed'));
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`).resolves();

      const result = await volumeService.getVolumeFilePath('fluxapp1');
      expect(result.path).to.equal(`${APP_VOLUMES}/fluxapp1FLUXFSVOL`);
    });
  });

  // A buffered loop device caches the image a second time, charged to the app's
  // memory cgroup, and the loop worker cannot reclaim that copy at the limit.
  describe('direct I/O on app volumes', () => {
    const dir = `${APPS_FOLDER}fluxapp1`;
    const losetupCalls = () => callsFor('losetup');

    beforeEach(() => {
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8').resolves(mountinfoWith(dir));
    });

    it('switches a buffered loop device to direct I/O', async () => {
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/dio', 'utf8').resolves('0\n');

      expect(await volumeService.useDirectIo(dir)).to.be.true;

      expect(losetupCalls()).to.have.length(1);
      expect(losetupCalls()[0].args[1]).to.include({ runAsRoot: true });
      expect(losetupCalls()[0].args[1].params).to.deep.equal(['--direct-io=on', '/dev/loop0']);
    });

    it('leaves a device already using direct I/O alone', async () => {
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/dio', 'utf8').resolves('1\n');

      expect(await volumeService.useDirectIo(dir)).to.be.true;

      expect(losetupCalls()).to.have.length(0);
    });

    // ZFS aligns direct I/O to its record size, which no loop device's block
    // size reaches: the kernel refuses and the volume keeps working buffered.
    it('keeps a volume the kernel will not switch buffered, and does not ask again', async () => {
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/dio', 'utf8').resolves('0\n');
      dispatchRunCommand({ losetup: async () => ({ error: new Error('set direct io failed: Invalid argument'), stdout: '', stderr: '' }) });

      expect(await volumeService.useDirectIo(dir)).to.be.false;
      expect(await volumeService.useDirectIo(dir)).to.be.false;

      expect(losetupCalls()).to.have.length(1);
    });

    it('does nothing for a path that is not a mounted loop device', async () => {
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8').resolves(mountinfoWith('/elsewhere'));

      expect(await volumeService.useDirectIo(dir)).to.be.false;

      expect(losetupCalls()).to.have.length(0);
    });

    it('switches a volume it mounts', async () => {
      mountedAnew.ids().forEach(mountedAnew.settle);
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      // Not mounted when asked, mounted on loop0 once the mount has run.
      let mounted = false;
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .callsFake(async () => (mounted ? mountinfoWith(dir) : mountinfoWith('/elsewhere')));
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/dio', 'utf8').resolves('0\n');
      dispatchRunCommand({
        mount: async () => { mounted = true; return { error: null, stdout: '', stderr: '' }; },
        blkid: async () => ({ error: null, stdout: 'uuid\n', stderr: '' }),
      });

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.include({ mounted: true, alreadyMounted: false });
      expect(mountedAnew.ids(), 'noted for the syncthing monitor').to.deep.equal(['fluxapp1']);
      expect(losetupCalls()).to.have.length(1);
      expect(callsFor('mount')[0].callId).to.be.lessThan(losetupCalls()[0].callId);

      mountedAnew.settle('fluxapp1');
      expect((await volumeService.ensureAppVolumeMounted('app1')).alreadyMounted).to.equal(true);
      expect(mountedAnew.ids(), 'one that was mounted already').to.deep.equal([]);
    });

    // A node upgrading with its apps up has every volume mounted buffered. The
    // reconciler's pass over them is what switches them, without a remount.
    it('switches a volume that is already mounted', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'uuid' });
      fsStub.promises.readFile.withArgs('/sys/block/loop0/loop/dio', 'utf8').resolves('0\n');

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: true, alreadyMounted: true });
      expect(losetupCalls()).to.have.length(1);
    });
  });

  describe('ensureAppVolumeMounted tests', () => {
    beforeEach(() => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      deviceHelperStub.listMountedFilesystems.resolves([{ source: '/dev/sda1', target: '/dat' }]);
      // the ordinary host: the kernel offers loop devices. A test about a host
      // that does not is the one that says so.
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
    });

    it('should be a no-op when the app dir is already a mountpoint', async () => {
      // the mountedness comes from mountinfo - proving the composition once.
      // Answered per path, not for every read: a blanket resolve hands the
      // mountinfo blob back as the loop device's backing file, which is a
      // state the kernel cannot produce and would be recorded as an image path.
      fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8')
        .resolves(mountinfoWith(`${APPS_FOLDER}fluxapp1`));

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: true, alreadyMounted: true });
      expect(callsFor('mount')).to.have.lengthOf(0);
      expect(callsFor('mountpoint')).to.have.lengthOf(0);
    });

    it('should mount the discovered image and set the empty mountpoint immutable first', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.include({ mounted: true, alreadyMounted: false });
      const chattr = callsFor('chattr');
      expect(chattr).to.have.lengthOf(1);
      expect(chattr[0].args[1].params).to.deep.equal(['+i', `${APPS_FOLDER}fluxapp1`]);
      const mount = callsFor('mount');
      expect(mount).to.have.lengthOf(1);
      // nosuid/nodev are asserted as part of the argv, not just the loop option:
      // a volume holds data its owner writes, so a setuid bit or a device node
      // arriving there - by extraction, by copy, by the app itself - must not be
      // honoured. Dropping either option is a silent privilege regression, so it
      // fails here rather than going unnoticed.
      expect(mount[0].args[1].params).to.deep.equal(['-o', 'loop,nosuid,nodev', '/dat/fluxapp1FLUXFSVOL', `${APPS_FOLDER}fluxapp1`]);
      // the flag must be set BEFORE the mount shadows the bare dir
      expect(chattr[0].calledBefore(mount[0])).to.be.true;
    });

    describe('a volume whose shrink in place a restart cut short', () => {
      const IMAGE = '/dat/fluxapp1FLUXFSVOL';

      beforeEach(() => {
        appsRuntimeStateStub.getShrinkingInPlace.resolves(true);
        fsStub.promises.access.rejects(enoent());
        fsStub.promises.access.withArgs(IMAGE).resolves();
        fsStub.promises.readdir.resolves([]);
      });

      it('is checked before it is mounted, and no longer recorded as shrinking', async () => {
        dispatchRunCommand({
          mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
          pgrep: async () => ({ error: Object.assign(new Error('no process'), { code: 1 }), stdout: '', stderr: '' }),
        });

        const result = await volumeService.ensureAppVolumeMounted('app1');

        expect(result).to.deep.include({ mounted: true });
        const [check] = callsFor('e2fsck');
        expect(check.args[1].params).to.deep.equal(['-f', '-p', LOOP]);
        expect(check.calledBefore(callsFor('mount')[0])).to.equal(true);
        sinon.assert.calledWith(appsRuntimeStateStub.setShrinkingInPlace, 'fluxapp1', false);
      });

      it('is not mounted while a resize2fs or e2fsck still works on it', async () => {
        dispatchRunCommand({
          mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
          pgrep: async () => ({ error: null, stdout: '4242\n', stderr: '' }),
        });

        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal({ mounted: false, reason: 'volume_reshaping' });
        expect(callsFor('e2fsck')).to.have.lengthOf(0);
        expect(callsFor('mount')).to.have.lengthOf(0);
      });

      it('is not mounted when its filesystem does not check clean', async () => {
        dispatchRunCommand({
          mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
          pgrep: async () => ({ error: Object.assign(new Error('no process'), { code: 1 }), stdout: '', stderr: '' }),
          e2fsck: async () => ({ error: Object.assign(new Error('UNEXPECTED INCONSISTENCY'), { code: 4 }), stdout: '', stderr: '' }),
        });

        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal({ mounted: false, reason: 'volume_check_failed' });
        expect(callsFor('mount')).to.have.lengthOf(0);
        sinon.assert.notCalled(appsRuntimeStateStub.setShrinkingInPlace);
      });

      [8, 32, 137, null].forEach((code) => {
        it(`is not mounted, and is repaired or given up as a damaged one, when its check did not finish (exit ${code})`, async () => {
          dispatchRunCommand({
            mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
            pgrep: async () => ({ error: Object.assign(new Error('no process'), { code: 1 }), stdout: '', stderr: '' }),
            e2fsck: async () => ({ error: Object.assign(new Error('did not finish'), { code }), stdout: '', stderr: '' }),
          });

          const { mounted, reason } = await volumeService.ensureAppVolumeMounted('app1');

          expect({ mounted, reason }).to.deep.equal({ mounted: false, reason: 'volume_check_unfinished' });
          expect(volumeService.isVolumeDamaged(reason)).to.equal(true);
          expect(volumeService.isVolumeLost(reason)).to.equal(false);
          expect(callsFor('mount')).to.have.lengthOf(0);
          sinon.assert.notCalled(appsRuntimeStateStub.setShrinkingInPlace);
        });
      });
    });

    // The reason exists so a failing disk is not reported as a missing image,
    // and refusing is a choice: mount would have fallen back to a read-only
    // loop mount. Both halves are pinned - the reason, and that nothing is
    // mounted or made immutable on a filesystem that cannot take the write.
    it('refuses a volume on a read-only host filesystem, naming the disk', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      deviceHelperStub.listMountedFilesystems.resolves([
        { source: '/dev/sda1', target: '/dat', readOnly: true },
      ]);
      // the refusal is taken from the full table, which is what a write
      // actually resolves through
      deviceHelperStub.listAllMounts.resolves([
        { source: '/dev/sda1', target: '/dat', fstype: 'ext4', readOnly: true },
      ]);
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'host_filesystem_readonly' });
      expect(callsFor('mount')).to.have.lengthOf(0);
      expect(callsFor('chattr')).to.have.lengthOf(0);
    });

    it('should not set the immutable flag over leaked content, but still mount (shadowing it)', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves(['leaked.db']);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.true;
      expect(callsFor('chattr')).to.have.lengthOf(0);
      expect(callsFor('mount')).to.have.lengthOf(1);
      expect(logStub.warn.calledWithMatch(/shadowed/)).to.be.true;
    });

    it('should create a missing mountpoint directory before mounting', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.rejects(enoent());

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.true;
      const mkdir = callsFor('mkdir');
      expect(mkdir).to.have.lengthOf(1);
      expect(mkdir[0].args[1].params).to.deep.equal(['-p', `${APPS_FOLDER}fluxapp1`]);
    });

    // Two reads of the same record are two chances to disagree, and the mount
    // is decided from both: the path to mount comes from one, the stamp it is
    // held to from the other. A record that changed between them, or a second
    // read that failed where the first did not, skips the check entirely.
    it('decides the mount from a single read of the record', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: 'u-1' });
      fsStub.promises.access.resolves();

      await volumeService.ensureAppVolumeMounted('app1');

      sinon.assert.calledOnce(appsRuntimeStateStub.getVolumeImage);
    });

    // The read-only check gates the mount, so a table that did not arrive
    // must not read as "nothing says read-only" and start a container over a
    // volume it cannot write to.
    it('does not mount when the table the read-only check needs did not arrive', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/mnt/data/fluxapp1FLUXFSVOL', fsUuid: 'u-1' });
      fsStub.promises.access.resolves();
      deviceHelperStub.listAllMounts.rejects(new Error('findmnt failed'));

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'mount_table_unreadable' });
      expect(
        serviceHelperStub.runCommand.getCalls().some((c) => c.args[0] === 'mount'),
        'mounted the volume without establishing the disk is writable',
      ).to.equal(false);
    });

    // The stamp is a claim about the RECORDED path, so an image found anywhere
    // else was never compared against it. The record is replaced rather than
    // the volume refused - a volume legitimately re-created elsewhere must not
    // be refused for good - so the fact is handed back instead of swallowed.
    it('says so when the image was found somewhere other than its record', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'u-1' });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/test/flux/appvolumes/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.equal(true);
      expect(result.imageMoved, 'an image found elsewhere was adopted silently').to.equal(true);
    });

    it('says nothing moved when the image is where the record puts it', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'u-1' });
      fsStub.promises.access.resolves();
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'u-1\n', stderr: '' }),
      });

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.imageMoved).to.equal(false);
    });

    // An image found while the record could not be read is not known to be the
    // one this node put there - there is nothing to compare it against - so
    // mounting it would skip the stamp and then write it down as ours. It
    // defers under the fault instead, and scores nothing against the operator.
    it('does not adopt an image found while the record could not be read', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      appsRuntimeStateStub.getVolumeImage.rejects(new Error('MongoNetworkError'));
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/test/flux/appvolumes/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'record_unreadable' });
      expect(
        serviceHelperStub.runCommand.getCalls().some((c) => c.args[0] === 'mount'),
        'an unverifiable image was mounted',
      ).to.equal(false);
      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });

    // The recorded path answering EIO is not the recorded path being absent:
    // the genuine image may still be there, and a stale copy the search reaches
    // first would otherwise be mounted and written down in its place.
    it('does not adopt an image found while the recorded path could not be read', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'u-1' });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL')
        .rejects(Object.assign(new Error('EIO'), { code: 'EIO' }));
      fsStub.promises.access.withArgs('/test/flux/appvolumes/fluxapp1FLUXFSVOL').resolves();

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'candidate_path_unreadable' });
      sinon.assert.notCalled(appsRuntimeStateStub.setVolumeImage);
    });

    // The reason a mount did not happen is what other services act on, so an
    // image nothing could look for must not arrive as one that is not there.
    it('reports the mount table, not a missing image, when it could not be read', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      deviceHelperStub.listMountedFilesystems.rejects(new Error('findmnt failed'));
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'mount_table_unreadable' });
    });

    // The two ways a search can come up short are different faults, and the
    // reason is what an operator reads: naming the mount table for a disk
    // answering EIO sends whoever reads it to the wrong thing.
    it('names the unreadable path, not the mount table, when a candidate fails', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').rejects(Object.assign(new Error('EIO'), { code: 'EIO' }));

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'candidate_path_unreadable' });
    });

    it('should report volume_file_missing when no image exists anywhere', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'volume_file_missing' });
      expect(callsFor('mount')).to.have.lengthOf(0);
    });

    it('reports a missing volume FluxOS owes the component as owed', async () => {
      appsRuntimeStateStub.isVolumeOwed.resolves(true);
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: null, removedByFluxOs: true });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'volume_owed' });
      expect(callsFor('mount')).to.have.lengthOf(0);
    });

    it('does not call a missing volume missing when whether it is owed cannot be read', async () => {
      appsRuntimeStateStub.isVolumeOwed.rejects(new Error('MongoNetworkError'));
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'record_unreadable' });
    });

    it('reports an image FluxOS deleted as its own, not as missing', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: null, removedByFluxOs: true });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'volume_removed_by_fluxos' });
      expect(callsFor('mount')).to.have.lengthOf(0);
    });

    it('does not call an image FluxOS deleted its own while the search was incomplete', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: null, removedByFluxOs: true });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').rejects(Object.assign(new Error('EIO'), { code: 'EIO' }));

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'candidate_path_unreadable' });
    });

    it('should treat a lost mount race as success when the dir turns out mounted', async () => {
      let mountpointCalls = 0;
      dispatchRunCommand({
        mountpoint: async () => {
          mountpointCalls += 1;
          // unmounted on the first probe; mounted on the re-probe after our own mount fails
          return mountpointCalls === 1
            ? { error: new Error('not mounted'), stdout: '', stderr: '' }
            : { error: null, stdout: '', stderr: '' };
        },
        mount: async () => ({ error: new Error('already mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: true, alreadyMounted: true });
    });

    // A mount failure says something about the image only once the host is
    // known to be able to mount at all. The two arms are pinned together so
    // neither reason can quietly absorb the other.
    it('reports the host, not the image, when no loop device can be had', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => ({ error: new Error('failed to set up loop device'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.access.withArgs('/dev/loop-control').rejects(enoent());
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'loop_unavailable' });
    });

    // mkdir -p fails both when the parent denies it and when the path is
    // already something else. Only the second says an app's directory was
    // replaced, and that one is not the host's doing.
    it('names a replaced app directory rather than an unavailable mountpoint', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mkdir: async () => ({ error: new Error('File exists'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.readdir.rejects(Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }));
      fsStub.promises.lstat.resolves({ isDirectory: () => false });

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'mount_point_not_a_directory' });
    });

    it('reports the mountpoint as unavailable when it is the parent that refuses', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mkdir: async () => ({ error: new Error('Permission denied'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.readdir.rejects(enoent());
      fsStub.promises.lstat.rejects(enoent());

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.reason).to.include('mount_point_unavailable');
    });

    // The loop machinery being offered is not a device being free. A mount can
    // still fail for the host's reasons, so the image is asked directly: a
    // filesystem the kernel recognises means the failure was not the image,
    // and the operator is not scored for it.
    it('names the host when the mount fails over an image that still holds a filesystem', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => ({ error: new Error('could not find any free loop device'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'ext4\n', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.false;
      expect(result.reason).to.include('mount_host_refused');
    });

    describe('a volume that is looked at before it is mounted in place', () => {
      const IMAGE = '/dat/fluxapp1FLUXFSVOL';
      const IN_PLACE = `${APPS_FOLDER}fluxapp1`;
      const LOOK = '/test/flux/volumelook/fluxapp1';
      const failed = (message) => ({ error: Object.assign(new Error(message), { code: 32 }), stdout: '', stderr: '' });
      const ok = { error: null, stdout: '', stderr: '' };
      let mounted;
      let steps;
      let answers;
      let look;

      beforeEach(() => {
        mounted = new Set();
        steps = [];
        answers = { mount: () => ok, umount: () => ok, e2fsck: () => ok };
        fsStub.promises.access.rejects(enoent());
        fsStub.promises.access.withArgs('/dev/loop-control').resolves();
        fsStub.promises.access.withArgs(IMAGE).resolves();
        fsStub.promises.readdir.resolves([]);
        fsStub.promises.readFile.withArgs('/proc/self/mountinfo', 'utf8').callsFake(async () => mountinfoWith('/', ...mounted));
        dispatchRunCommand({
          mount: async ({ params }) => {
            const answer = answers.mount(params.at(-1));
            if (!answer.error) { mounted.add(params.at(-1)); steps.push(`mount ${params.at(-1)}`); }
            return answer;
          },
          umount: async ({ params }) => {
            const answer = answers.umount();
            if (!answer.error) { mounted.delete(params[0]); steps.push(`umount ${params[0]}`); }
            return answer;
          },
          blkid: async () => ({ error: null, stdout: 'ext4\n', stderr: '' }),
          pgrep: async () => ({ error: Object.assign(new Error('none'), { code: 1 }), stdout: '', stderr: '' }),
          e2fsck: async () => { steps.push('e2fsck'); return answers.e2fsck(); },
        });
        look = {
          needed: sinon.stub().resolves(true),
          judge: sinon.stub().callsFake(async (appId, at) => { steps.push(`judge ${at}`); return {}; }),
          judgeMounted: sinon.stub().callsFake(async (appId, at) => { steps.push(`judge mounted ${at}`); return {}; }),
          mountWhilePaused: sinon.stub().callsFake(async (appId, mount) => { steps.push('while paused'); return mount(); }),
        };
        volumeService.setVolumeLook(look);
      });

      const waited = { mounted: false, reason: 'volume_data_not_established' };

      it('is mounted elsewhere, judged and unmounted there, and only then mounted in place', async () => {
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.include({ mounted: true, alreadyMounted: false });
        expect(steps).to.deep.equal([`mount ${LOOK}`, `judge ${LOOK}`, `umount ${LOOK}`, `mount ${IN_PLACE}`]);
        expect(callsFor('mount').map((call) => call.args[1].params.slice(0, 3))).to.deep.equal(Array(2).fill(['-o', 'loop,nosuid,nodev', IMAGE]));
      });

      it('is mounted in place at once when it needs no look', async () => {
        look.needed.resolves(false);
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.include({ mounted: true });
        expect(steps).to.deep.equal([`mount ${IN_PLACE}`]);
      });

      it('is judged where it is, once, when this process finds it mounted', async () => {
        mounted.add(IN_PLACE);
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.include({ mounted: true, alreadyMounted: true });
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.include({ mounted: true, alreadyMounted: true });
        expect(steps).to.deep.equal([`judge mounted ${IN_PLACE}`]);
      });

      it('is not given to anything while that judge waits, and is judged again when asked again', async () => {
        mounted.add(IN_PLACE);
        look.judgeMounted.onFirstCall().resolves({ wait: true });
        look.judgeMounted.onSecondCall().rejects(new Error('unexpected'));
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal(waited);
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal(waited);
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.include({ mounted: true });
      });

      it('is not judged again once this process has looked at it and mounted it', async () => {
        await volumeService.ensureAppVolumeMounted('app1');
        await volumeService.ensureAppVolumeMounted('app1');
        expect(look.judgeMounted.called).to.equal(false);
      });

      it('is judged again as another volume once it was deleted', async () => {
        await volumeService.ensureAppVolumeMounted('app1');
        volumeService.forgetVolume('fluxapp1');
        await volumeService.ensureAppVolumeMounted('app1');
        expect(look.judgeMounted.calledOnce).to.equal(true);
      });

      it('is not mounted in place while it has to wait, and is looked at again when asked again', async () => {
        look.judge.onFirstCall().resolves({ wait: true });
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal(waited);
        expect(mounted.size).to.equal(0);
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.include({ mounted: true });
      });

      it('is neither lost nor damaged while it waits', () => {
        ['volume_data_not_established', 'volume_look_not_ended: target is busy'].forEach((reason) => {
          expect(volumeService.isVolumeLost(reason)).to.equal(false);
          expect(volumeService.isVolumeDamaged(reason)).to.equal(false);
        });
      });

      it('waits when it could not be judged', async () => {
        look.judge.rejects(new Error('unexpected'));
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal(waited);
        expect(mounted.size).to.equal(0);
      });

      it('is mounted holding its folder paused when it is judged so, and the mount is told what was judged', async () => {
        const judged = { whilePaused: true, held: true };
        look.judge.resolves(judged);
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.include({ mounted: true });
        expect(steps).to.deep.equal([`mount ${LOOK}`, `umount ${LOOK}`, 'while paused', `mount ${IN_PLACE}`]);
        expect(look.mountWhilePaused.firstCall.args[2]).to.equal(judged);
      });

      it('waits when its folder is no longer paused', async () => {
        look.judge.resolves({ whilePaused: true });
        look.mountWhilePaused.resolves(null);
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal(waited);
        expect(mounted.size).to.equal(0);
      });

      it('is not mounted in place while the look cannot be unmounted', async () => {
        answers.umount = () => failed('target is busy');
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal({ mounted: false, reason: 'volume_look_not_ended: target is busy' });
        expect([...mounted]).to.deep.equal([LOOK]);
      });

      it('has a look a restart cut short ended first', async () => {
        mounted.add(LOOK);
        await volumeService.ensureAppVolumeMounted('app1');
        expect(steps.slice(0, 2)).to.deep.equal([`umount ${LOOK}`, `mount ${LOOK}`]);
      });

      it('is left for that look after a shrink whose check corrected it', async () => {
        mounted.add(IN_PLACE);
        fsStub.promises.stat.resolves({ size: 20 * 1024 ** 3, isDirectory: () => true });
        appsRuntimeStateStub.isFilesystemRepaired.resolves(true);
        await volumeService.resizeVolume('fluxapp1', 10).catch(() => {});
        expect(steps.filter((step) => step.includes(IN_PLACE))).to.deep.equal([`umount ${IN_PLACE}`]);
      });

      it('is looked at after the repair of a filesystem that did not mount', async () => {
        let tries = 0;
        answers.mount = () => { tries += 1; return tries === 1 ? failed('structure needs cleaning') : ok; };
        answers.e2fsck = () => ({ error: Object.assign(new Error('exit 1'), { code: 1 }), stdout: '', stderr: '' });
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.include({ mounted: true });
        expect(steps).to.deep.equal(['e2fsck', `mount ${LOOK}`, `judge ${LOOK}`, `umount ${LOOK}`, `mount ${IN_PLACE}`]);
      });

      it('says why when the mount in place is refused after the look', async () => {
        answers.mount = (target) => (target === LOOK ? ok : failed('no free loop device'));
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal({ mounted: false, reason: 'mount_host_refused: no free loop device' });
      });
    });

    describe('a filesystem the kernel knows and does not mount', () => {
      const IMAGE = '/dat/fluxapp1FLUXFSVOL';
      const exits = (code) => ({ error: code ? Object.assign(new Error(`exit ${code}`), { code }) : null, stdout: '', stderr: '' });
      let mounts;
      let checks;
      let behaviours;
      const ran = (command) => serviceHelperStub.runCommand.getCalls().filter((call) => call.args[0] === command).map((call) => call.args[1].params);

      beforeEach(() => {
        dockerServiceStub.getAppIdentifier.returns('fluxapp1');
        mounts = [exits(32)];
        checks = [exits(0)];
        const next = (answers) => (answers.length > 1 ? answers.shift() : answers[0]);
        behaviours = {
          mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
          mount: async () => next(mounts),
          blkid: async () => ({ error: null, stdout: 'ext4\n', stderr: '' }),
          losetup: async () => exits(0),
          pgrep: async () => exits(1),
          e2fsck: async () => next(checks),
        };
        dispatchRunCommand(behaviours);
        fsStub.promises.access.rejects(enoent());
        fsStub.promises.access.withArgs('/dev/loop-control').resolves();
        fsStub.promises.access.withArgs(IMAGE).resolves();
        fsStub.promises.readdir.resolves([]);
      });

      [1, 2, 3].forEach((code) => {
        it(`is mounted once the check has repaired it (exit ${code})`, async () => {
          mounts = [exits(32), exits(0)];
          checks = [exits(code)];
          expect(await volumeService.ensureAppVolumeMounted('app1')).to.include({ mounted: true });
          expect(ran('e2fsck'), 'only the repairs it makes unasked').to.deep.equal([['-f', '-p', LOOP]]);
        });
      });

      describe('on record as repaired', () => {
        const records = () => appsRuntimeStateStub.setFilesystemRepaired.getCalls().map((call) => call.args);
        const mount = () => volumeService.ensureAppVolumeMounted('app1');

        it('is so from before the run, and stays so when the run corrected something', async () => {
          mounts = [exits(32), exits(0)];
          checks = [exits(1)];
          await mount();
          expect(records()).to.deep.equal([['fluxapp1', true]]);
          const run = serviceHelperStub.runCommand.getCalls().find((call) => call.args[0] === 'e2fsck');
          expect(appsRuntimeStateStub.setFilesystemRepaired.firstCall.calledBefore(run)).to.equal(true);
        });

        it('stays so when the run left errors or did not finish', async () => {
          checks = [exits(4)];
          await mount();
          expect(records()).to.deep.equal([['fluxapp1', true]]);
        });

        it('is so no more when the run found nothing to correct', async () => {
          await mount();
          expect(records()).to.deep.equal([['fluxapp1', true], ['fluxapp1', false]]);
        });

        it('keeps the record of an earlier repair, whatever this run finds', async () => {
          appsRuntimeStateStub.isFilesystemRepaired.resolves(true);
          await mount();
          expect(records()).to.deep.equal([]);
        });

        it('is not checked while that cannot be recorded, and is not taken for damaged', async () => {
          appsRuntimeStateStub.setFilesystemRepaired.rejects(new Error('database down'));
          const { reason } = await mount();
          expect(ran('e2fsck')).to.deep.equal([]);
          expect(volumeService.isVolumeDamaged(reason) || volumeService.isVolumeLost(reason)).to.equal(false);
        });

        it('is so for a repair in full too', async () => {
          checks = [exits(1), exits(0)];
          await volumeService.repairVolume('app1');
          expect(records()).to.deep.equal([['fluxapp1', true]]);
        });
      });

      it('is damaged when the check leaves errors', async () => {
        checks = [exits(4)];
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal({ mounted: false, reason: 'volume_damaged' });
        expect(ran('mount')).to.have.length(1);
      });

      it('is the host\'s to answer for when the check finds nothing wrong, and is not checked again until it has mounted', async () => {
        expect((await volumeService.ensureAppVolumeMounted('app1')).reason).to.include('mount_host_refused');
        expect((await volumeService.ensureAppVolumeMounted('app1')).reason).to.include('mount_host_refused');
        expect(ran('e2fsck')).to.have.length(1);

        mounts = [exits(0)];
        expect((await volumeService.ensureAppVolumeMounted('app1')).mounted).to.equal(true);
        mounts = [exits(32)];
        await volumeService.ensureAppVolumeMounted('app1');
        expect(ran('e2fsck')).to.have.length(2);
      });

      describe('for a caller that waits for no check', () => {
        const pass = () => volumeService.ensureAppVolumeMounted('app1', { awaitCheck: false });
        let finishCheck;
        let ended;

        beforeEach(() => {
          finishCheck = null;
          ended = Promise.withResolvers();
          volumeService.setOnUnawaitedCheckEnded((appId, result) => ended.resolve({ appId, result }));
          dispatchRunCommand({
            ...behaviours,
            e2fsck: () => new Promise((resolve) => { finishCheck = (code) => resolve(exits(code)); }),
          });
        });
        afterEach(() => volumeService.setOnUnawaitedCheckEnded(() => {}));

        it('is being checked, and mounts once the check has repaired it', async () => {
          mounts = [exits(32), exits(0)];
          expect(await pass()).to.deep.equal({ mounted: false, reason: 'volume_checking' });
          await until(() => finishCheck);
          expect(ran('mount'), 'not mounted beside its check').to.have.length(1);

          finishCheck(1);

          const { appId, result } = await ended.promise;
          expect(appId).to.equal('fluxapp1');
          expect(result).to.include({ mounted: true });
          expect(ran('mount')).to.have.length(2);
        });

        it('is told damaged once the check ends so', async () => {
          await pass();
          await until(() => finishCheck);

          finishCheck(4);

          expect((await ended.promise).result).to.deep.equal({ mounted: false, reason: 'volume_damaged' });
        });

        it('is being checked after a shrink cut short, too', async () => {
          appsRuntimeStateStub.getShrinkingInPlace.resolves(true);
          mounts = [exits(0)];
          expect(await pass()).to.deep.equal({ mounted: false, reason: 'volume_checking' });
          await until(() => finishCheck);

          finishCheck(0);

          expect((await ended.promise).result).to.include({ mounted: true });
        });

        it('is answered with the mount itself when nothing has to be checked', async () => {
          let told = false;
          volumeService.setOnUnawaitedCheckEnded(() => { told = true; });
          mounts = [exits(0)];

          expect(await pass()).to.include({ mounted: true, alreadyMounted: false });
          await new Promise((resolve) => { setImmediate(resolve); });

          expect(told).to.equal(false);
        });
      });

      describe('found damaged, and left alone', () => {
        const pass = () => volumeService.ensureAppVolumeMounted('app1');

        beforeEach(async () => {
          checks = [exits(4)];
          expect((await pass()).reason).to.equal('volume_damaged');
        });

        it('is tried again without being checked again', async () => {
          expect(await pass()).to.deep.equal({ mounted: false, reason: 'volume_damaged' });
          expect(await pass()).to.deep.equal({ mounted: false, reason: 'volume_damaged' });
          expect(ran('e2fsck')).to.have.length(1);
          expect(ran('mount')).to.have.length(3);
        });

        it('is checked again when it is another volume, the last one deleted', async () => {
          volumeService.forgetVolume('fluxapp1');
          checks = [exits(0)];
          expect((await pass()).reason).to.include('mount_host_refused');
          expect(ran('e2fsck')).to.have.length(2);
        });

        it('mounts once it was put right by hand, and is checked when it is damaged again', async () => {
          mounts = [exits(0)];
          expect(await pass()).to.include({ mounted: true });
          mounts = [exits(32)];
          await pass();
          expect(ran('e2fsck')).to.have.length(2);
        });

        it('is checked when it does not mount after something else had it mounted', async () => {
          dispatchRunCommand({ ...behaviours, mountpoint: async () => exits(0) });
          expect(await pass()).to.include({ mounted: true, alreadyMounted: true });
          dispatchRunCommand(behaviours);
          await pass();
          expect(ran('e2fsck')).to.have.length(2);
        });

        it('is checked when it does not mount after a full repair', async () => {
          checks = [exits(1), exits(0), exits(4)];
          expect(await volumeService.repairVolume('app1')).to.equal('repaired');
          await pass();
          expect(ran('e2fsck').map(([, mode]) => mode)).to.deep.equal(['-p', '-y', '-n', '-p']);
        });
      });

      it('is checked again when its check did not finish', async () => {
        checks = [exits(8), exits(4)];
        expect((await volumeService.ensureAppVolumeMounted('app1')).reason).to.equal('volume_check_unfinished');
        expect((await volumeService.ensureAppVolumeMounted('app1')).reason).to.equal('volume_damaged');
        expect(ran('e2fsck')).to.have.length(2);
      });

      it('is repaired or given up as a damaged one when its check does not finish', async () => {
        for (const failed of [exits(8), exits(32), exits(127), { error: Object.assign(new Error('timed out'), { killed: true }), stdout: '' }]) {
          checks = [failed];
          // eslint-disable-next-line no-await-in-loop
          const { mounted, reason } = await volumeService.ensureAppVolumeMounted('app1');
          expect({ mounted, reason }).to.deep.equal({ mounted: false, reason: 'volume_check_unfinished' });
          expect(volumeService.isVolumeDamaged(reason)).to.equal(true);
        }
      });

      it('is not touched while anything uses the image, nor when that cannot be told', async () => {
        const inUse = { losetup: async () => ({ error: null, stdout: `/dev/loop3: []: (${IMAGE})\n` }) };
        const unasked = { losetup: async () => exits(5) };
        const toolRunning = { pgrep: async () => exits(0) };
        for (const holder of [inUse, unasked, toolRunning]) {
          dispatchRunCommand({ ...behaviours, ...holder });
          // eslint-disable-next-line no-await-in-loop
          expect((await volumeService.ensureAppVolumeMounted('app1')).reason).to.include('mount_host_refused');
          // eslint-disable-next-line no-await-in-loop
          expect(await volumeService.repairVolume('app1')).to.equal('unanswered');
        }
        expect(ran('e2fsck')).to.have.length(0);
      });

      const until = async (ready) => {
        for (let i = 0; i < 500 && !ready(); i += 1) await new Promise((resolve) => { setImmediate(resolve); }); // eslint-disable-line no-await-in-loop
        expect(Boolean(ready()), 'the case got as far as it needs').to.equal(true);
      };
      // The first caller stops just short of its mount until it is let go.
      const holdFirstCaller = () => {
        const held = {};
        fsStub.promises.readdir.onFirstCall().callsFake(() => new Promise((resolve) => { held.release = () => resolve([]); }));
        return held;
      };

      it('is mounted by no caller while it is repaired, one that came before the repair included', async () => {
        const early = holdFirstCaller();
        let finishRepair;
        const mountsDuringRepair = [];
        dispatchRunCommand({
          ...behaviours,
          mount: async () => { mountsDuringRepair.push(Boolean(finishRepair)); return exits(32); },
          e2fsck: ({ params }) => (params.includes('-y') ? new Promise((resolve) => { finishRepair = () => resolve(exits(0)); }) : exits(0)),
        });
        const first = volumeService.ensureAppVolumeMounted('app1');
        await until(() => early.release);
        const repair = volumeService.repairVolume('app1');
        for (let i = 0; i < 50; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); // eslint-disable-line no-await-in-loop
        expect(Boolean(finishRepair), 'the repair waits for the caller that has the volume').to.equal(false);
        early.release();
        await first;
        await until(() => finishRepair);
        const later = await volumeService.ensureAppVolumeMounted('app1');
        const after = await volumeService.ensureAppVolumeMounted('app1');
        finishRepair();
        expect(await repair).to.equal('repaired');
        expect([later, after]).to.deep.equal(Array(2).fill({ mounted: false, reason: 'volume_checking' }));
        expect(mountsDuringRepair).to.deep.equal([false]);
      });

      it('is mounted once for callers that come together, and only the one that mounted says it was moved', async () => {
        mounts = [exits(0)];
        appsRuntimeStateStub.getVolumeImage.resolves({ path: '/elsewhere/fluxapp1FLUXFSVOL', fsUuid: 'a' });
        const early = holdFirstCaller();
        const callers = [1, 2, 3].map(() => volumeService.ensureAppVolumeMounted('app1'));
        await until(() => early.release);
        early.release();
        const [first, ...others] = await Promise.all(callers);
        expect(first).to.include({ mounted: true, imageMoved: true });
        expect(others).to.deep.equal(Array(2).fill({ mounted: true, alreadyMounted: true }));
        expect(ran('mount')).to.have.length(1);
      });

      it('is checked once for callers that come together after a shrink cut short', async () => {
        appsRuntimeStateStub.getShrinkingInPlace.resolves(true);
        let running = 0;
        let most = 0;
        dispatchRunCommand({
          ...behaviours,
          mount: async () => exits(0),
          e2fsck: async () => {
            running += 1;
            most = Math.max(most, running);
            await new Promise((resolve) => { setImmediate(resolve); });
            running -= 1;
            return exits(0);
          },
        });
        const answers = await Promise.all([volumeService.ensureAppVolumeMounted('app1'), volumeService.ensureAppVolumeMounted('app1')]);
        expect(most).to.equal(1);
        expect(ran('e2fsck')).to.have.length(1);
        expect(answers.map(({ mounted, reason }) => ({ mounted, reason }))).to.deep.equal([{ mounted: true, reason: undefined }, { mounted: false, reason: 'volume_checking' }]);
      });

      it('is checked and repaired through a loop device of the image, detached whatever comes of it', async () => {
        checks = [exits(4)];
        await volumeService.ensureAppVolumeMounted('app1');
        await volumeService.repairVolume('app1');
        expect(toolLoops.attached).to.deep.equal([IMAGE, IMAGE, IMAGE]);
        expect(toolLoops.detached).to.deep.equal([LOOP, LOOP, LOOP]);
        serviceHelperStub.runCommand.resetHistory();
        const removal = new AbortController();
        dispatchRunCommand({ ...behaviours, e2fsck: async () => { removal.abort(new Error('removed')); return { error: removal.signal.reason, stdout: '' }; } });
        await volumeService.repairVolume('app1', removal.signal);
        expect(toolLoops.detached, 'after one that was stopped').to.have.length(4);
      });

      it('is not checked nor repaired when no loop device can be had, which says nothing of it', async () => {
        toolLoops.refused = true;
        expect((await volumeService.ensureAppVolumeMounted('app1')).reason).to.include('mount_host_refused');
        expect(await volumeService.repairVolume('app1')).to.equal('unanswered');
        expect(ran('e2fsck')).to.have.length(0);
        expect(toolLoops.detached).to.have.length(0);
      });

      it('is not called damaged when something outside FluxOS mounted it before the check had it', async () => {
        checks = [exits(8)];
        fsStub.promises.readFile.withArgs('/proc/self/mountinfo').resolves(`31 29 7:9 / /elsewhere rw shared:1 - ext4 ${LOOP} rw\n`);
        expect(await volumeService.repairVolume('app1')).to.equal('unanswered');
        fsStub.promises.readFile.withArgs('/proc/self/mountinfo').resolves(`31 29 7:9 / ${LOOP} rw shared:1 - ext4 /dev/loop1 rw\n`);
        expect(await volumeService.repairVolume('app1'), 'another device').to.equal('failed');
      });

      it('is freed of a device nothing uses, and repaired', async () => {
        const listed = [`/dev/loop3: []: (${IMAGE})\n/dev/loop4: []: (${IMAGE})\n`, ''];
        dispatchRunCommand({ ...behaviours, losetup: async () => ({ error: null, stdout: listed.shift() ?? '' }) });
        checks = [exits(1), exits(0)];
        expect(await volumeService.repairVolume('app1')).to.equal('repaired');
        expect(toolLoops.detached.slice(0, 2)).to.deep.equal(['/dev/loop3', '/dev/loop4']);
      });

      it('is checked by one caller at a time, and mounted by none meanwhile', async () => {
        let finish;
        dispatchRunCommand({ ...behaviours, e2fsck: () => new Promise((resolve) => { finish = () => resolve(exits(4)); }) });
        const first = volumeService.ensureAppVolumeMounted('app1');
        while (!finish) await new Promise((resolve) => { setImmediate(resolve); }); // eslint-disable-line no-await-in-loop
        expect(await volumeService.ensureAppVolumeMounted('app1')).to.deep.equal({ mounted: false, reason: 'volume_checking' });
        expect(await volumeService.repairVolume('app1')).to.equal('unanswered');
        finish();
        expect((await first).reason).to.equal('volume_damaged');
      });

      describe('repairVolume', () => {
        it('repairs in full, and believes the filesystem rather than the repair', async () => {
          checks = [exits(1), exits(0)];
          expect(await volumeService.repairVolume('app1')).to.equal('repaired');
          expect(ran('e2fsck')).to.deep.equal([['-f', '-y', LOOP], ['-f', '-n', LOOP]]);
        });

        it('says so when the filesystem is still broken, whatever the repair said', async () => {
          for (const repair of [exits(0), exits(1), exits(4), exits(5)]) {
            checks = [repair, exits(4)];
            // eslint-disable-next-line no-await-in-loop
            expect(await volumeService.repairVolume('app1')).to.equal('damaged');
          }
        });

        [8, 9, 12, 32, 33, 127, 128, 137, null].forEach((code) => {
          it(`says nothing of a filesystem whose repair did not finish (exit ${code}), however broken it looks`, async () => {
            checks = [{ error: Object.assign(new Error('did not finish'), { code }), stdout: '' }, exits(4)];
            expect(await volumeService.repairVolume('app1')).to.equal('failed');
            expect(ran('e2fsck')).to.deep.equal([['-f', '-y', LOOP]]);
          });
        });

        it('says nothing of a filesystem the look after the repair did not finish on', async () => {
          for (const left of [exits(1), exits(8), exits(12), { error: new Error('spawn failed'), stdout: '' }]) {
            checks = [exits(1), left];
            // eslint-disable-next-line no-await-in-loop
            expect(await volumeService.repairVolume('app1')).to.equal('failed');
          }
        });

        describe('that did not finish, by what is left in the image', () => {
          const GIB = 1024 ** 3;
          const superblock = (bytes, blockSize, { magic = 0xEF53, wide = false } = {}) => {
            const block = Buffer.alloc(1024);
            const blocks = bytes / blockSize;
            block.writeUInt16LE(magic, 56);
            block.writeUInt32LE(Math.log2(blockSize / 1024), 24);
            block.writeUInt32LE(blocks % 2 ** 32, 4);
            // What a filesystem without the 64-bit feature holds there means something else.
            block.writeUInt32LE(wide ? Math.floor(blocks / 2 ** 32) : 0xFFFFFFFF, 336);
            if (wide) block.writeUInt32LE(0x80, 96);
            return block;
          };
          let close;
          const imageHolds = (size, blocks = {}) => {
            close = sinon.stub().resolves();
            fsStub.promises.open.withArgs(IMAGE, 'r').resolves({
              close,
              stat: async () => ({ size }),
              read: async (buffer, at, length, offset) => {
                (blocks[offset] ?? Buffer.alloc(length)).copy(buffer, at, 0, length);
                return { bytesRead: length, buffer };
              },
            });
          };

          beforeEach(() => { checks = [exits(8)]; });

          it('is damaged for good when no superblock is left', async () => {
            imageHolds(10 * GIB);
            expect(await volumeService.repairVolume('app1')).to.equal('damaged');
            sinon.assert.calledOnce(close);
          });

          it('is damaged for good when the look after it does not finish and no superblock is left', async () => {
            checks = [exits(1), exits(8)];
            imageHolds(10 * GIB);
            expect(await volumeService.repairVolume('app1')).to.equal('damaged');
          });

          // The blocks mke2fs names as backups for an image of that size and block size.
          [
            [4096, 840, [32768, 98304, 163840, 229376, 294912, 819200, 884736, 1605632, 2654208, 4096000, 7962624, 11239424, 20480000, 23887872, 71663616, 78675968, 102400000, 214990848]],
            [4096, 1, [32768, 98304, 163840, 229376]],
            [2048, 20, [16384, 49152, 81920, 114688, 147456, 409600, 442368, 802816, 1327104, 2048000, 3981312, 5619712, 10240000]],
            [1024, 5, [8193, 24577, 40961, 57345, 73729, 204801, 221185, 401409, 663553, 1024001, 1990657, 2809857, 5120001]],
          ].forEach(([blockSize, gib, backups]) => {
            it(`may still be repaired from any one superblock left, of ${gib} GiB in blocks of ${blockSize}`, async () => {
              for (const offset of [1024, ...backups.map((block) => block * blockSize)]) {
                imageHolds(gib * GIB, { [offset]: superblock(gib * GIB, blockSize) });
                // eslint-disable-next-line no-await-in-loop
                expect(await volumeService.repairVolume('app1'), `left at ${offset}`).to.equal('failed');
                sinon.assert.calledOnce(close);
              }
            });
          });

          it('is damaged for good when the image is shorter than every superblock says', async () => {
            const whole = superblock(10 * GIB, 4096);
            const larger = { 1024: whole, [32768 * 4096]: whole };
            imageHolds(5 * GIB, larger);
            expect(await volumeService.repairVolume('app1')).to.equal('damaged');
            imageHolds(5 * GIB, { ...larger, [98304 * 4096]: superblock(5 * GIB, 4096) });
            expect(await volumeService.repairVolume('app1'), 'one that fits is left').to.equal('failed');
          });

          it('reads the whole size of a filesystem of more than 2^32 blocks', async () => {
            const size = 5 * 2 ** 42;
            imageHolds(size - 4096, { 1024: superblock(size, 1024, { wide: true }) });
            expect(await volumeService.repairVolume('app1')).to.equal('damaged');
            imageHolds(size, { 1024: superblock(size, 1024, { wide: true }) });
            expect(await volumeService.repairVolume('app1')).to.equal('failed');
          });

          it('is not judged when the image cannot be read', async () => {
            expect(await volumeService.repairVolume('app1'), 'not opened').to.equal('failed');
            imageHolds(10 * GIB);
            const file = await fsStub.promises.open(IMAGE, 'r');
            file.read = async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
            expect(await volumeService.repairVolume('app1'), 'a read failed').to.equal('failed');
            sinon.assert.calledOnce(close);
          });
        });

        it('is run with no limit on its time, its output or its silence', async () => {
          checks = [exits(1), exits(0)];
          const limits = sinon.spy(serviceHelperStub, 'runStreamingCommand');
          await volumeService.repairVolume('app1');
          expect(limits.callCount).to.equal(2);
          limits.getCalls().forEach(({ args: [, options] }) => expect(options).to.not.have.any.keys('timeout', 'idleTimeout', 'maxBuffer'));
        });

        it('is stopped by its signal, in the repair and in the look after it', async () => {
          for (const during of ['-y', '-n']) {
            const removal = new AbortController();
            dispatchRunCommand({
              ...behaviours,
              e2fsck: async ({ params, signal }) => {
                expect(signal.aborted).to.equal(false);
                if (params[1] !== during) return exits(1);
                removal.abort(new Error('removed'));
                expect(signal.aborted).to.equal(true);
                return { error: signal.reason, stdout: '' };
              },
            });
            // eslint-disable-next-line no-await-in-loop
            expect(await volumeService.repairVolume('app1', removal.signal)).to.equal('unanswered');
            expect(ran('e2fsck').at(-1)[1]).to.equal(during);
          }
        });
      });
    });

    // The probe runs through the same sudo and the same fork the mount just
    // failed on, so the case where it cannot answer is the case it is asked
    // in. An unanswered probe is not evidence that the image is at fault, and
    // only the image is scored against the operator.
    it('names the host when the image could not be probed at all', async () => {
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => ({ error: new Error('could not find any free loop device'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: Object.assign(new Error('exit 1'), { code: 1 }), stdout: '', stderr: 'sudo: a password is required' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.false;
      expect(result.reason, 'an unprobed image was scored against the operator').to.include('mount_host_refused');
    });

    // blkid exits 2 for a device it recognises no filesystem on. With a record
    // that this node stamped an image at this path, that IS about the image: it
    // has been overwritten.
    it('names the image when a recorded image holds no filesystem', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => ({ error: new Error('bad superblock'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: Object.assign(new Error('exit 2'), { code: 2 }), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.reason).to.include('mount_failed');
    });

    // blkid answers a file that is not there exactly as it answers one holding
    // no filesystem: exit 2, nothing on stdout. Only the second is about the
    // image, and the first is what an uninstall crossing a reconcile leaves.
    it('names the host when the image is gone by the time the failure is explained', async () => {
      let mountAttempted = false;
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => {
          mountAttempted = true;
          return { error: new Error('No such file or directory'), stdout: '', stderr: '' };
        },
        blkid: async () => ({ error: Object.assign(new Error('exit 2'), { code: 2 }), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      // There when it is found, gone when the mount failure is being explained.
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').callsFake(async () => {
        if (mountAttempted) throw enoent();
      });
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.false;
      expect(result.reason, 'a deleted image was scored as one written over').to.not.include('mount_failed');
      expect(result.reason).to.include('mount_host_refused');
    });

    it('should report mount_failed when a recorded image fails to mount and the dir stays unmounted', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => ({ error: new Error('bad superblock'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.false;
      expect(result.reason).to.include('mount_failed');
      expect(result.reason).to.include('bad superblock');
    });

    // An unstamped image that holds no filesystem is an install that died
    // between allocating the file and formatting it - the node's own unfinished
    // work, not an image an owner overwrote, so it is not scored as one.
    it('reports an incomplete install when an unstamped image holds no filesystem', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves(null);
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => ({ error: new Error('bad superblock'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: Object.assign(new Error('exit 2'), { code: 2 }), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.reason).to.include('volume_incomplete_install');
      expect(result.reason).to.not.include('mount_failed');
    });

    // FluxOS marks the record before it deletes the image, so an image at the
    // path afterwards is one the delete did not take or one FluxOS was making
    // in its place: the stamp the record held claims nothing about it.
    it('reports an incomplete install when an image FluxOS deleted is replaced by one with no filesystem', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1', removedByFluxOs: true });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => ({ error: new Error('bad superblock'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: Object.assign(new Error('exit 2'), { code: 2 }), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.reason).to.include('volume_incomplete_install');
    });

    it('reports an owed volume whose image holds no filesystem as owed, whatever the record stamped', async () => {
      appsRuntimeStateStub.isVolumeOwed.resolves(true);
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        mount: async () => ({ error: new Error('bad superblock'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: Object.assign(new Error('exit 2'), { code: 2 }), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result).to.deep.equal({ mounted: false, reason: 'volume_owed' });
    });

    it('mounts and records an image at the path of one FluxOS deleted, whatever its stamp', async () => {
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1', removedByFluxOs: true });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'made-in-its-place\n', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs('/dev/loop-control').resolves();
      fsStub.promises.access.withArgs('/dat/fluxapp1FLUXFSVOL').resolves();
      fsStub.promises.readdir.resolves([]);

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.be.true;
      expect(result.imageMoved).to.not.equal(true);
      sinon.assert.calledWith(appsRuntimeStateStub.setVolumeImage, 'fluxapp1', '/dat/fluxapp1FLUXFSVOL', 'made-in-its-place');
    });
  });

  describe('the top folder of a mounted volume', () => {
    it('is fixed when this process first meets the volume mounted, and once', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');

      expect((await volumeService.ensureAppVolumeMounted('app1')).mounted).to.equal(true);
      expect((await volumeService.ensureAppVolumeMounted('app1')).mounted).to.equal(true);

      sinon.assert.calledOnceWithExactly(topLevelStub.settleTopLevel, `${APPS_FOLDER}fluxapp1`);
    });

    it('is fixed every time this process mounts the volume', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'ours-1\n', stderr: '' }),
      });
      fsStub.promises.access.resolves();

      expect((await volumeService.ensureAppVolumeMounted('app1')).mounted).to.equal(true);
      expect((await volumeService.ensureAppVolumeMounted('app1')).mounted).to.equal(true);

      expect(topLevelStub.settleTopLevel.callCount).to.equal(2);
    });

    // A new filesystem has the flag off, whatever was settled at the path before it.
    it('is settled for a new filesystem mounted at a path this process has settled, and not again after', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      await volumeService.ensureAppVolumeMounted('app1');
      topLevelStub.settleTopLevel.resetHistory();

      await volumeService.settleMountedVolume(`${APPS_FOLDER}fluxapp1`);
      sinon.assert.calledOnceWithExactly(topLevelStub.settleTopLevel, `${APPS_FOLDER}fluxapp1`);

      expect((await volumeService.ensureAppVolumeMounted('app1')).mounted).to.equal(true);
      sinon.assert.calledOnce(topLevelStub.settleTopLevel);
    });

    it('is settled at the next look when it could not be for a new filesystem', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      await volumeService.ensureAppVolumeMounted('app1');
      topLevelStub.settleTopLevel.onSecondCall().rejects(new Error('The top folder of fluxapp1 could not be fixed'));

      await expect(volumeService.settleMountedVolume(`${APPS_FOLDER}fluxapp1`)).to.be.rejectedWith('could not be fixed');
      expect((await volumeService.ensureAppVolumeMounted('app1')).mounted).to.equal(true);

      sinon.assert.calledThrice(topLevelStub.settleTopLevel);
    });

    // The one that did not mount it is told it is mounted already, of a volume whose top folder
    // was fixed when another mount was there.
    it('is fixed for each caller of a mount made again', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      await volumeService.ensureAppVolumeMounted('app1');
      topLevelStub.settleTopLevel.resetHistory();
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/dat/fluxapp1FLUXFSVOL', fsUuid: 'ours-1' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
        blkid: async () => ({ error: null, stdout: 'ours-1\n', stderr: '' }),
      });
      fsStub.promises.access.resolves();

      const results = await Promise.all([volumeService.ensureAppVolumeMounted('app1'), volumeService.ensureAppVolumeMounted('app1')]);

      expect(results.map(({ mounted, alreadyMounted }) => [mounted, alreadyMounted])).to.deep.equal([[true, false], [true, true]]);
      expect(topLevelStub.settleTopLevel.callCount).to.equal(2);
    });

    it('a volume that is not mounted has its reason kept until it is mounted', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      const failing = async () => {
        topLevelStub.settleTopLevel.rejects(new Error('Operation not supported'));
        await volumeService.ensureAppVolumeMounted('app1');
      };
      expect(volumeService.mountFault('fluxapp1')).to.equal(null);

      await failing();
      expect(volumeService.mountFault('fluxapp1')).to.equal('top_folder_not_fixed: Operation not supported');

      topLevelStub.settleTopLevel.resolves();
      await volumeService.ensureAppVolumeMounted('app1');
      expect(volumeService.mountFault('fluxapp1')).to.equal(null);
    });

    it('a volume that is deleted leaves no reason behind', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      topLevelStub.settleTopLevel.rejects(new Error('Operation not supported'));
      await volumeService.ensureAppVolumeMounted('app1');

      volumeService.forgetVolume('fluxapp1');

      expect(volumeService.mountFault('fluxapp1')).to.equal(null);
    });

    it('a volume whose top folder cannot be fixed is not reported mounted', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxapp1');
      topLevelStub.settleTopLevel.rejects(new Error('The top folder of fluxapp1 could not be fixed: Operation not supported'));

      const result = await volumeService.ensureAppVolumeMounted('app1');

      expect(result.mounted).to.equal(false);
      expect(result.reason).to.match(/^top_folder_not_fixed: /);
    });
  });

  describe('ensureMountPathsExist tests', () => {
    // the app dir reads as an already-mounted volume unless a test overrides it
    const mountCommands = () => serviceHelperStub.runCommand.getCalls().filter((c) => ['mkdir', 'install', 'touch', 'chmod', 'mount', 'chattr'].includes(c.args[0]));
    const missing = (name, appId = 'fluxwebserver_testapp') => fsStub.promises.lstat.withArgs(`${APPS_FOLDER}${appId}/${name}`).rejects(enoent());

    it('should refuse to create paths when the volume is missing (bare dir would take the writes)', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([{ name: 'appdata', isFile: false }]);
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent()); // no volume image anywhere

      await expect(
        volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data' }, 'testapp', true, null),
      ).to.be.rejectedWith(/not mounted.*refusing to create/);
      expect(callsFor('mkdir')).to.have.lengthOf(0);
    });

    it('should skip creating paths that already exist', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([
        { name: 'appdata', isFile: false },
        { name: 'config.yaml', isFile: true },
      ]);
      await volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data|f:config.yaml:/etc/config.yaml' }, 'testapp', true, null);

      expect(mountCommands()).to.have.lengthOf(0); // nothing created
      expect(topLevelStub.withTopLevelOpen.called).to.equal(false); // and the top folder stays fixed
      sinon.assert.notCalled(openTopStub);
    });

    it('settles a file mount in its volume\'s turn, and creates no path for it itself', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([
        { name: 'appdata', isFile: false },
        { name: 'config.yaml', isFile: true },
      ]);

      await volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data|f:config.yaml:/etc/config.yaml' }, 'testapp', true, null);

      const mount = `${APPS_FOLDER}fluxwebserver_testapp`;
      sinon.assert.calledOnceWithExactly(topLevelStub.withTopLevel, mount, sinon.match.func);
      sinon.assert.calledOnceWithExactly(fileMountsStub.settle, mount, ['config.yaml'], openTopStub);
      expect(mountCommands()).to.have.lengthOf(0);
    });

    describe('on a volume that is still catching up', () => {
      const db = { name: 'db', containerData: 'r:/data|f:db.ini:/etc/db.ini' };
      const web = { name: 'web', containerData: '/tmp|c:0:conf:/conf|cf:0:app.ini:/etc/app.ini' };
      const app = { name: 'testapp', version: 8, compose: [db, web] };
      const settled = () => fileMountsStub.settle.getCalls().map((call) => [call.args[0], call.args[1]]);

      beforeEach(() => {
        dockerServiceStub.getAppIdentifier.callsFake((id) => `flux${id}`);
        sharedVolumesStub.volumeIsCatchingUp.returns(true);
        sharedVolumesStub.volumesCatchingUp.returns(['fluxdb_testapp']);
      });

      it('makes no file of the component\'s own for a container that is only created, and makes it for a start', async () => {
        mountParserStub.parseContainerData.returns({ allMounts: [] });
        mountParserStub.getRequiredLocalPaths.returns([{ name: 'appdata', isFile: false }, { name: 'db.ini', isFile: true }]);

        missing('file-mounts', 'fluxdb_testapp');

        await volumeService.ensureMountPathsExist(db, 'testapp', true, app);
        sinon.assert.calledOnceWithExactly(sharedVolumesStub.volumeIsCatchingUp, db, 'fluxdb_testapp');
        expect(settled()).to.deep.equal([]);
        // the folder it comes into: syncthing cannot make one at the volume's top
        expect(callsFor('mkdir').map((call) => call.args[1].params)).to.deep.equal([['-m', '777', `${APPS_FOLDER}fluxdb_testapp/file-mounts`]]);

        await volumeService.ensureMountPathsExist(db, 'testapp', true, app, { starting: true });
        expect(settled()).to.deep.equal([[`${APPS_FOLDER}fluxdb_testapp`, ['db.ini']]]);
      });

      it('makes the folders and no file on another component\'s for a container that is only created, and the file for a start', async () => {
        mountParserStub.MountType = { COMPONENT_PRIMARY: 'cp', COMPONENT_DIRECTORY: 'cd', COMPONENT_FILE: 'cf' };
        mountParserStub.parseContainerData.returns({
          allMounts: [
            { type: 'cd', componentIndex: 0, subdir: 'conf', isFile: false },
            { type: 'cf', componentIndex: 0, subdir: 'app.ini', isFile: true },
          ],
        });
        mountParserStub.getRequiredLocalPaths.returns([]);
        missing('conf', 'fluxdb_testapp');
        missing('file-mounts', 'fluxdb_testapp');

        await volumeService.ensureMountPathsExist(web, 'testapp', true, app);
        expect(callsFor('mkdir').map((call) => call.args[1].params[2])).to.deep.equal([`${APPS_FOLDER}fluxdb_testapp/conf`, `${APPS_FOLDER}fluxdb_testapp/file-mounts`]);
        expect(settled()).to.deep.equal([]);

        await volumeService.ensureMountPathsExist(web, 'testapp', true, app, { starting: true });
        expect(settled()).to.deep.equal([[`${APPS_FOLDER}fluxdb_testapp`, ['app.ini']]]);
      });
    });

    it('restTopLevelAsSpecified says whether the app has file mounts in the component\'s volume, whichever component mounts them', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      const app = { name: 'testapp', compose: [{ name: 'webserver' }, { name: 'sidecar' }] };
      mountParserStub.volumeMountsOf = sinon.stub().returns({ folders: ['mods'], local: [], files: ['config.yaml'] });

      await volumeService.restTopLevelAsSpecified(app, app.compose[0], 'webserver_testapp');
      sinon.assert.calledOnceWithExactly(mountParserStub.volumeMountsOf, app, app.compose[0]);
      sinon.assert.calledOnceWithExactly(topLevelStub.restAsSpecified, `${APPS_FOLDER}fluxwebserver_testapp`, true);

      topLevelStub.restAsSpecified.resetHistory();
      mountParserStub.volumeMountsOf.returns({ folders: ['mods'], local: [], files: [] });
      await volumeService.restTopLevelAsSpecified(app, app.compose[0], 'webserver_testapp');
      sinon.assert.calledOnceWithExactly(topLevelStub.restAsSpecified, `${APPS_FOLDER}fluxwebserver_testapp`, false);

      topLevelStub.restAsSpecified.resetHistory();
      mountParserStub.volumeMountsOf.returns(null);
      await expect(volumeService.restTopLevelAsSpecified(app, app.compose[0], 'webserver_testapp')).to.be.rejectedWith('cannot be read');
      sinon.assert.notCalled(topLevelStub.restAsSpecified);
    });

    it('settleFileMounts settles a component\'s file mounts in its volume\'s turn, and asks nothing of one without any', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      const app = { name: 'testapp', compose: [{ name: 'webserver' }, { name: 'sidecar' }] };
      mountParserStub.volumeMountsOf = sinon.stub().returns({ folders: ['mods'], local: [], files: ['config.yaml', 'node-id'] });

      await volumeService.settleFileMounts(app, app.compose[0], 'webserver_testapp');

      sinon.assert.calledOnceWithExactly(mountParserStub.volumeMountsOf, app, app.compose[0]);

      sinon.assert.calledOnceWithExactly(fileMountsStub.settle, `${APPS_FOLDER}fluxwebserver_testapp`, ['config.yaml', 'node-id'], openTopStub);

      fileMountsStub.settle.resetHistory();
      mountParserStub.volumeMountsOf.returns({ folders: ['mods'], local: [], files: [] });
      await volumeService.settleFileMounts(app, app.compose[0], 'webserver_testapp');
      sinon.assert.notCalled(fileMountsStub.settle);
      sinon.assert.calledOnce(topLevelStub.withTopLevel);

      mountParserStub.volumeMountsOf.returns(null);
      const refused = await volumeService.settleFileMounts(app, app.compose[0], 'webserver_testapp').then(() => null, (error) => error);
      expect(refused, 'a specification that cannot be read').to.be.an('error');
      sinon.assert.notCalled(fileMountsStub.settle);
    });

    it('creates nothing for an app whose file mount could not be settled', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([{ name: 'config.yaml', isFile: true }]);
      fileMountsStub.settle.rejects(new Error('Refused: config.yaml in the volume is not a plain file'));

      await expect(
        volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data|f:config.yaml:/etc/config.yaml' }, 'testapp', true, null),
      ).to.be.rejectedWith('not a plain file');
    });

    it('creates a missing directory as root, with its mode, in the top folder opened for it', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([
        { name: 'appdata', isFile: false },
        { name: 'logs', isFile: false },
      ]);
      missing('logs');

      await volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data|m:logs:/var/log' }, 'testapp', true, null);

      const expectedPath = `${APPS_FOLDER}fluxwebserver_testapp/logs`;
      const mkdir = callsFor('mkdir');
      expect(mkdir).to.have.lengthOf(1);
      expect(mkdir[0].args[1]).to.include({ runAsRoot: true });
      expect(mkdir[0].args[1].params).to.deep.equal(['-m', '777', expectedPath]);
      sinon.assert.calledOnceWithExactly(topLevelStub.withTopLevelOpen, `${APPS_FOLDER}fluxwebserver_testapp`, sinon.match.func);
    });

    it('changes the mode of nothing it did not create', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([
        { name: 'appdata', isFile: false },
        { name: 'logs', isFile: false },
      ]);
      missing('appdata');

      await volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data|m:logs:/var/log' }, 'testapp', true, null);

      expect(callsFor('chmod')).to.have.lengthOf(0);
      expect(callsFor('mkdir').map((call) => call.args[1].params)).to.deep.equal([['-m', '777', `${APPS_FOLDER}fluxwebserver_testapp/appdata`]]);
    });

    it('throws when a directory could not be created', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([{ name: 'logs', isFile: false }]);
      missing('logs');
      dispatchRunCommand({
        mkdir: async () => ({ error: new Error('mkdir failed'), stdout: '', stderr: '' }),
      });

      await expect(
        volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data|m:logs:/var/log' }, 'testapp', true, null),
      ).to.be.rejectedWith('mkdir failed');
    });

    it('should create multiple missing files and directories', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([
        { name: 'appdata', isFile: false },
        { name: 'logs', isFile: false },
        { name: 'config.yaml', isFile: true },
        { name: 'cache', isFile: false },
      ]);
      missing('logs');
      missing('config.yaml');
      missing('cache');

      await volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data|m:logs:/var/log|f:config.yaml:/etc/config.yaml|m:cache:/var/cache' }, 'testapp', true, null);

      expect(mountCommands()).to.have.lengthOf(2);
      expect(callsFor('mkdir')).to.have.lengthOf(2);
      sinon.assert.calledOnceWithExactly(fileMountsStub.settle, `${APPS_FOLDER}fluxwebserver_testapp`, ['config.yaml'], openTopStub);
    });

    it('should construct the identifier correctly for non-component apps', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxtestapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([{ name: 'appdata', isFile: false }]);
      fsStub.promises.access.resolves();

      await volumeService.ensureMountPathsExist({ containerData: '/data' }, 'testapp', false, null);

      expect(dockerServiceStub.getAppIdentifier.calledWith('testapp')).to.be.true;
    });

    it('should throw when containerData parsing fails', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.throws(new Error('Invalid containerData syntax'));

      await expect(
        volumeService.ensureMountPathsExist({ name: 'webserver', containerData: 'invalid:syntax:extra' }, 'testapp', true, null),
      ).to.be.rejectedWith('Invalid containerData syntax');
    });

    it('should ensure component-reference paths exist (and not create them when present)', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxbackup_testapp');
      mountParserStub.parseContainerData.returns({
        allMounts: [
          { type: 'primary', subdir: 'appdata', isFile: false },
          {
            type: 'component_primary', componentIndex: 0, subdir: 'appdata', isFile: false,
          },
        ],
      });
      mountParserStub.getRequiredLocalPaths.returns([{ name: 'appdata', isFile: false }]); // refs filtered out here

      const fullAppSpecs = { version: 4, compose: [{ name: 'db' }, { name: 'backup' }] };
      await volumeService.ensureMountPathsExist({ name: 'backup', containerData: '/data|0:/database' }, 'testapp', true, fullAppSpecs);

      expect(mountCommands()).to.have.lengthOf(0);
      expect(topLevelStub.withTopLevelOpen.called).to.equal(false);
    });

    it('should throw when a component-reference mount has no full app specifications', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxbackup_testapp');
      mountParserStub.parseContainerData.returns({
        allMounts: [
          {
            type: 'component_primary', componentIndex: 0, subdir: 'appdata', containerPath: '/database', isFile: false,
          },
        ],
      });
      mountParserStub.getRequiredLocalPaths.returns([]);

      await expect(
        volumeService.ensureMountPathsExist({ name: 'backup', containerData: '/data|0:/database' }, 'testapp', true, null),
      ).to.be.rejectedWith('Component reference mount requires full app specifications');
    });

    // Mounting replaces the record with where the image actually is, so the
    // pass that mounts is the only one that can report the move. This is one
    // of the passes that mounts.
    it('records an image it mounted from somewhere other than the record', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([]);
      appsRuntimeStateStub.getVolumeImage.resolves({ path: '/somewhere/else/fluxwebserver_testappFLUXFSVOL', fsUuid: 'u-old' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs(`${APP_VOLUMES}/fluxwebserver_testappFLUXFSVOL`).resolves();
      fsStub.promises.readdir.resolves([]);

      await volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data' }, 'testapp', true, null);

      expect(callsFor('mount'), 'this pass did not mount, so it had nothing to report').to.have.lengthOf(1);
      sinon.assert.calledWith(
        tamperStub.recordEvent,
        'testapp',
        'volume_image_moved',
        sinon.match(/webserver_testapp.*somewhere other than where this node recorded it/),
      );
    });

    it('records nothing when the image mounted from where the record puts it', async () => {
      dockerServiceStub.getAppIdentifier.returns('fluxwebserver_testapp');
      mountParserStub.parseContainerData.returns({ allMounts: [] });
      mountParserStub.getRequiredLocalPaths.returns([]);
      appsRuntimeStateStub.getVolumeImage.resolves({ path: `${APP_VOLUMES}/fluxwebserver_testappFLUXFSVOL`, fsUuid: 'u-same' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs(`${APP_VOLUMES}/fluxwebserver_testappFLUXFSVOL`).resolves();
      fsStub.promises.readdir.resolves([]);

      await volumeService.ensureMountPathsExist({ name: 'webserver', containerData: '/data' }, 'testapp', true, null);

      expect(callsFor('mount'), 'nothing was mounted, so recording nothing proves nothing').to.have.lengthOf(1);
      sinon.assert.notCalled(tamperStub.recordEvent);
    });

    // The referenced component's volume is mounted by this pass too, and the
    // move is as unrecoverable there.
    it('records a moved image on a component-reference volume it mounted', async () => {
      dockerServiceStub.getAppIdentifier.withArgs('backup_testapp').returns('fluxbackup_testapp');
      dockerServiceStub.getAppIdentifier.withArgs('db_testapp').returns('fluxdb_testapp');
      mountParserStub.parseContainerData.returns({
        allMounts: [
          {
            type: 'component_primary', componentIndex: 0, subdir: 'appdata', isFile: false,
          },
        ],
      });
      mountParserStub.getRequiredLocalPaths.returns([]);
      // This component's own image is where the record puts it; the one it
      // mounts from the other component is not.
      appsRuntimeStateStub.getVolumeImage.withArgs('fluxbackup_testapp')
        .resolves({ path: `${APP_VOLUMES}/fluxbackup_testappFLUXFSVOL`, fsUuid: 'u-b' });
      appsRuntimeStateStub.getVolumeImage.withArgs('fluxdb_testapp')
        .resolves({ path: '/somewhere/else/fluxdb_testappFLUXFSVOL', fsUuid: 'u-d' });
      dispatchRunCommand({
        mountpoint: async () => ({ error: new Error('not mounted'), stdout: '', stderr: '' }),
      });
      fsStub.promises.access.rejects(enoent());
      fsStub.promises.access.withArgs(`${APP_VOLUMES}/fluxbackup_testappFLUXFSVOL`).resolves();
      fsStub.promises.access.withArgs(`${APP_VOLUMES}/fluxdb_testappFLUXFSVOL`).resolves();
      fsStub.promises.readdir.resolves([]);

      const fullAppSpecs = { version: 4, compose: [{ name: 'db' }, { name: 'backup' }] };
      await volumeService.ensureMountPathsExist({ name: 'backup', containerData: '/data|0:/database' }, 'testapp', true, fullAppSpecs);

      expect(callsFor('mount'), 'both volumes were expected to be mounted by this pass').to.have.lengthOf(2);
      sinon.assert.calledOnce(tamperStub.recordEvent);
      sinon.assert.calledWith(
        tamperStub.recordEvent,
        'testapp',
        'volume_image_moved',
        sinon.match(/db_testapp.*somewhere other than where this node recorded it/),
      );
    });
  });
});
