const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const proxyquire = require('proxyquire');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const realServiceHelper = require('../../ZelBack/src/services/serviceHelper');

chai.use(chaiAsPromised);
const { expect } = chai;

const RELEASE = '8.28.0';

// On a real folder standing for a mounted volume. The commands the module runs as
// root are carried out on it by the calls they make.
describe('fileMounts', () => {
  let mount;
  let commands;
  let sequences;
  let unrecorded;
  let recordedSizes;
  let unanswered;
  let openTop;
  let noRoom;

  // A time as syncthing writes it: to the nanosecond, with no fraction on a whole second.
  const rfc3339 = (nanoseconds) => {
    const whole = new Date(Number(nanoseconds / 1000000000n) * 1000).toISOString().slice(0, 19);
    const fraction = nanoseconds % 1000000000n;
    return fraction === 0n ? `${whole}Z` : `${whole}.${String(fraction).padStart(9, '0')}Z`;
  };

  // mkdir -m 777 <folder>; install -m 777 -T /dev/null <file>; ln -P -T [-f] <from> <to>
  const carryOut = async (command, params) => {
    const paths = params.filter((param) => param.startsWith('/') && param !== '/dev/null');
    if (command === 'mkdir') {
      if (noRoom) throw new Error('mkdir: cannot create directory: No space left on device');
      await fs.mkdir(paths[0]);
      await fs.chmod(paths[0], 0o777);
    } else if (command === 'install') {
      await fs.writeFile(paths[0], '', { flag: 'wx' });
      await fs.chmod(paths[0], 0o777);
    } else if (command === 'ln') {
      if (params.includes('-f')) await fs.rm(paths[1], { force: true });
      await fs.link(paths[0], paths[1]);
    } else {
      throw new Error(`no such command here: ${command}`);
    }
  };

  const moduleAtFloor = (floor) => proxyquire('../../ZelBack/src/services/appSystem/fileMounts', {
    config: { minimumFluxOSAllowedVersion: floor, fileMountsInFolderFrom: RELEASE },
    '../serviceHelper': {
      semverAtLeast: realServiceHelper.semverAtLeast,
      runCommand: async (command, { params }) => {
        commands.push([command, ...params].join(' '));
        return carryOut(command, params).then(() => ({ error: null }), (error) => ({ error }));
      },
    },
    '../syncthingService': {
      // As syncthingService answers: syncthing's record of the item, or a throw. The
      // record describes the file that is there, unless the test names the path as
      // one whose file syncthing has yet to record.
      getDbFile: async (folder, file) => {
        if (unanswered) throw Object.assign(new Error('socket hang up'), { httpStatus: null });
        if (sequences[file] === undefined) throw Object.assign(new Error('No such object in the index'), { httpStatus: 404 });
        const onDisk = await fs.lstat(path.join(mount, file), { bigint: true });
        const recorded = unrecorded.includes(file) ? onDisk.mtimeNs - 1n : onDisk.mtimeNs;
        return {
          local: {
            sequence: sequences[file], size: recordedSizes[file] ?? Number(onDisk.size), modified: rfc3339(recorded), deleted: false,
          },
          global: {},
          availability: [],
        };
      },
    },
  });
  const bridging = () => moduleAtFloor('8.25.0');
  const final = () => moduleAtFloor(RELEASE);

  const atRoot = (name = 'settings.json') => path.join(mount, name);
  const inFolder = (name = 'settings.json') => path.join(mount, 'file-mounts', name);
  const sameFile = async (name = 'settings.json') => {
    const [root, kept] = await Promise.all([fs.lstat(atRoot(name)), fs.lstat(inFolder(name))]);
    return root.isFile() && kept.isFile() && root.ino === kept.ino;
  };
  const withFolder = () => fs.mkdir(path.join(mount, 'file-mounts'));

  beforeEach(async () => {
    mount = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxfilemounts-'));
    await fs.mkdir(path.join(mount, 'appdata'));
    commands = [];
    sequences = {};
    unrecorded = [];
    recordedSizes = {};
    unanswered = false;
    openTop = sinon.stub().resolves();
    noRoom = false;
  });

  afterEach(async () => {
    await fs.rm(mount, { recursive: true, force: true });
  });

  describe('keptInFolder', () => {
    it('is false while a node on an earlier release can hold the app', () => {
      expect(moduleAtFloor('8.25.0').keptInFolder()).to.equal(false);
      expect(moduleAtFloor('8.27.9').keptInFolder()).to.equal(false);
    });

    it('is true once the floor is the first release that keeps them there', () => {
      expect(moduleAtFloor(RELEASE).keptInFolder()).to.equal(true);
      expect(moduleAtFloor('9.0.0').keptInFolder()).to.equal(true);
    });
  });

  it('names a file mount inside the file-mounts folder', () => {
    expect(final().folderRelative('enshrouded_server.json')).to.equal('file-mounts/enshrouded_server.json');
  });

  describe('replicatedTopNames', () => {
    const mounts = { folders: ['mods', 'logs'], files: ['settings.json'] };

    it('names appdata, the directory mounts and the file-mounts folder once every holder keeps file mounts there', () => {
      expect(final().replicatedTopNames(mounts)).to.deep.equal(['appdata', 'mods', 'logs', 'file-mounts']);
    });

    it('names each file mount too while a node on an earlier release can hold the app', () => {
      expect(bridging().replicatedTopNames(mounts)).to.deep.equal(['appdata', 'mods', 'logs', 'file-mounts', 'settings.json']);
    });

    it('names no file-mounts folder for a component without file mounts', () => {
      expect(bridging().replicatedTopNames({ folders: ['mods'], files: [] })).to.deep.equal(['appdata', 'mods']);
      expect(final().replicatedTopNames({ folders: [], files: [] })).to.deep.equal(['appdata']);
    });

    it('answers null when the mounts are not known', () => {
      expect(final().replicatedTopNames(null)).to.equal(null);
    });
  });

  describe('hasFolder', () => {
    it('is false on a volume without the folder, and for a link or a file of its name', async () => {
      expect(await final().hasFolder(mount)).to.equal(false);
      await fs.symlink('appdata', path.join(mount, 'file-mounts'));
      expect(await final().hasFolder(mount)).to.equal(false);
      await fs.rm(path.join(mount, 'file-mounts'));
      await fs.writeFile(path.join(mount, 'file-mounts'), '');
      expect(await final().hasFolder(mount)).to.equal(false);
    });

    it('is true once the folder is there', async () => {
      await withFolder();
      expect(await final().hasFolder(mount)).to.equal(true);
    });
  });

  describe('settle', () => {
    [['bridging', bridging], ['final', final]].forEach(([kind, module]) => {
      describe(`on a ${kind} node`, () => {
        it('makes the folder, an empty file open to any user, and its name at the top, when neither is there', async () => {
          await module().settle(mount, ['settings.json'], openTop);

          expect(await sameFile()).to.equal(true);
          expect(await fs.readFile(inFolder(), 'utf8')).to.equal('');
          // eslint-disable-next-line no-bitwise
          expect((await fs.stat(inFolder())).mode & 0o777).to.equal(0o777);
          // eslint-disable-next-line no-bitwise
          expect((await fs.stat(path.join(mount, 'file-mounts'))).mode & 0o777).to.equal(0o777);
          sinon.assert.called(openTop);
        });

        it('gives the file a volume made by an earlier release holds its place in the folder, keeping the file', async () => {
          await fs.writeFile(atRoot(), 'the settings');
          const before = (await fs.lstat(atRoot())).ino;

          await module().settle(mount, ['settings.json'], openTop);

          expect(await sameFile()).to.equal(true);
          expect((await fs.lstat(atRoot())).ino).to.equal(before);
          expect(await fs.readFile(inFolder(), 'utf8')).to.equal('the settings');
        });

        it('leaves the file a volume made by an earlier release holds as it is when the folder cannot be made, and gives it its place at a later settle', async () => {
          await fs.writeFile(atRoot(), 'the settings');
          noRoom = true;

          await module().settle(mount, ['settings.json'], openTop);

          expect(await fs.readFile(atRoot(), 'utf8')).to.equal('the settings');
          expect((await fs.readdir(mount)).sort()).to.deep.equal(['appdata', 'settings.json']);

          noRoom = false;
          await module().settle(mount, ['settings.json'], openTop);

          expect(await sameFile()).to.equal(true);
        });

        it('refuses a file mount with no file anywhere when the folder cannot be made', async () => {
          noRoom = true;

          await expect(module().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('No space left');
          expect(await fs.readdir(mount)).to.deep.equal(['appdata']);
        });

        it('leaves the top folder alone when only the folder\'s copy is missing', async () => {
          await withFolder();
          await fs.writeFile(atRoot(), 'the settings');

          await module().settle(mount, ['settings.json'], openTop);

          expect(await sameFile()).to.equal(true);
          sinon.assert.notCalled(openTop);
        });

        it('makes the name at the top for a file only the folder holds', async () => {
          await withFolder();
          await fs.writeFile(inFolder(), 'the settings');

          await module().settle(mount, ['settings.json'], openTop);

          expect(await sameFile()).to.equal(true);
          expect(await fs.readFile(atRoot(), 'utf8')).to.equal('the settings');
          sinon.assert.called(openTop);
        });

        it('does nothing to two names that are one file', async () => {
          await withFolder();
          await fs.writeFile(inFolder(), 'the settings');
          await fs.link(inFolder(), atRoot());

          await module().settle(mount, ['settings.json'], openTop);

          expect(commands).to.deep.equal([]);
          sinon.assert.notCalled(openTop);
        });

        it('settles every name it is given', async () => {
          await module().settle(mount, ['settings.json', 'node-id'], openTop);

          expect(await sameFile('settings.json')).to.equal(true);
          expect(await sameFile('node-id')).to.equal(true);
        });

        it('refuses a link at the name at the top', async () => {
          await withFolder();
          await fs.writeFile(inFolder(), 'the settings');
          await fs.symlink('/etc/hostname', atRoot());

          await expect(module().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('settings.json in the volume is not a plain file');
          expect(commands).to.deep.equal([]);
        });

        it('refuses a link, and a folder, where the folder\'s file belongs', async () => {
          await withFolder();
          await fs.writeFile(atRoot(), 'the settings');
          await fs.symlink('/etc/hostname', inFolder());
          await expect(module().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('file-mounts/settings.json in the volume is not a plain file');

          await fs.rm(inFolder());
          await fs.mkdir(inFolder());
          await expect(module().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('file-mounts/settings.json in the volume is not a plain file');
          expect(await fs.readFile(atRoot(), 'utf8')).to.equal('the settings');
          expect(commands).to.deep.equal([]);
        });

        it('refuses a link, and a file, where the folder belongs', async () => {
          await fs.symlink('appdata', path.join(mount, 'file-mounts'));
          await expect(module().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('file-mounts in the volume is not a plain directory');

          await fs.rm(path.join(mount, 'file-mounts'));
          await fs.writeFile(path.join(mount, 'file-mounts'), '');
          await expect(module().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('file-mounts in the volume is not a plain directory');
          expect(commands).to.deep.equal([]);
        });
      });
    });

    describe('two copies that have come apart on a volume that has never replicated', () => {
      beforeEach(async () => {
        await withFolder();
        await fs.writeFile(atRoot(), 'at the top');
        await fs.writeFile(inFolder(), 'in the folder');
        unanswered = true;
      });

      it('the folder\'s copy is the mount on a bridging node, and syncthing is not asked', async () => {
        expect(await bridging().currentCopy(mount, 'settings.json')).to.equal('file-mounts/settings.json');
        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await sameFile()).to.equal(true);
        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
        sinon.assert.called(openTop);
      });

      it('the folder\'s copy is the mount though a container has since written the one at the top', async () => {
        await fs.writeFile(atRoot(), 'written later');

        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
      });

      ['.stfolder', '.stignore'].forEach((own) => {
        it(`syncthing is asked once the volume holds ${own}`, async () => {
          await fs.writeFile(path.join(mount, own), '');

          await expect(bridging().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('syncthing could not be asked which changed last');
        });
      });
    });

    describe('two copies that have come apart', () => {
      beforeEach(async () => {
        await fs.mkdir(path.join(mount, '.stfolder'));
        await withFolder();
        await fs.writeFile(atRoot(), 'at the top');
        await fs.writeFile(inFolder(), 'in the folder');
      });

      it('on a final node the folder\'s copy is the mount, whatever syncthing says', async () => {
        sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };

        await final().settle(mount, ['settings.json'], openTop);

        expect(await sameFile()).to.equal(true);
        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
        sinon.assert.called(openTop);
      });

      it('on a bridging node the folder\'s copy is the mount when syncthing changed it last', async () => {
        sequences = { 'settings.json': 35, 'file-mounts/settings.json': 40 };

        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await sameFile()).to.equal(true);
        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
        sinon.assert.called(openTop);
      });

      it('on a bridging node the top-level copy is the mount when syncthing changed it last, and the top folder is left alone', async () => {
        sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };

        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await sameFile()).to.equal(true);
        expect(await fs.readFile(inFolder(), 'utf8')).to.equal('at the top');
        sinon.assert.notCalled(openTop);
      });

      it('on a bridging node neither copy is taken while syncthing cannot be asked, and both stay as they are', async () => {
        sequences = { 'settings.json': 35, 'file-mounts/settings.json': 40 };
        unanswered = true;

        await expect(bridging().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('syncthing could not be asked which changed last');

        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('at the top');
        expect(await fs.readFile(inFolder(), 'utf8')).to.equal('in the folder');
        expect(commands).to.deep.equal([]);

        unanswered = false;
        await bridging().settle(mount, ['settings.json'], openTop);
        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
      });

      it('on a bridging node a download answers with the name at the top while syncthing cannot be asked', async () => {
        sequences = { 'settings.json': 35, 'file-mounts/settings.json': 40 };
        unanswered = true;

        expect(await bridging().currentCopy(mount, 'settings.json')).to.equal('settings.json');
      });

      it('on a bridging node the order is syncthing\'s, not the files\' times', async () => {
        sequences = { 'settings.json': 35, 'file-mounts/settings.json': 40 };
        const long = new Date(Date.now() - 2 * 3600 * 1000);
        await fs.utimes(inFolder(), long, long);

        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
      });

      it('on a bridging node the folder\'s copy is the mount when its file is one syncthing has yet to record', async () => {
        sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };
        unrecorded = ['file-mounts/settings.json'];

        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await sameFile()).to.equal(true);
        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
      });

      it('on a bridging node the top-level copy is the mount when its file is one syncthing has yet to record', async () => {
        sequences = { 'settings.json': 35, 'file-mounts/settings.json': 40 };
        unrecorded = ['settings.json'];

        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await sameFile()).to.equal(true);
        expect(await fs.readFile(inFolder(), 'utf8')).to.equal('at the top');
      });

      it('on a bridging node a file of another size than the one recorded, at the time recorded, is one syncthing has yet to record', async () => {
        sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };
        recordedSizes = { 'file-mounts/settings.json': 4 };

        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
      });

      it('on a bridging node a file changed on a whole second is the file recorded', async () => {
        sequences = { 'settings.json': 35, 'file-mounts/settings.json': 40 };
        const whole = new Date(1798000000000);
        await fs.utimes(atRoot(), whole, whole);
        await fs.utimes(inFolder(), whole, whole);

        await bridging().settle(mount, ['settings.json'], openTop);

        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('in the folder');
      });

      it('on a bridging node neither copy is taken while syncthing has yet to record both, and both stay as they are', async () => {
        sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };
        unrecorded = ['settings.json', 'file-mounts/settings.json'];

        await expect(bridging().settle(mount, ['settings.json'], openTop)).to.be.rejectedWith('are both changing');

        expect(await fs.readFile(atRoot(), 'utf8')).to.equal('at the top');
        expect(await fs.readFile(inFolder(), 'utf8')).to.equal('in the folder');
        expect(commands).to.deep.equal([]);
      });

      [
        ['syncthing knows neither path', {}],
        ['syncthing knows only the folder\'s copy', { 'file-mounts/settings.json': 40 }],
        ['syncthing knows only the top-level copy', { 'settings.json': 40 }],
        ['syncthing puts both at one place', { 'settings.json': 40, 'file-mounts/settings.json': 40 }],
      ].forEach(([when, known]) => {
        it(`on a bridging node the top-level copy stands when ${when}`, async () => {
          sequences = known;

          await bridging().settle(mount, ['settings.json'], openTop);

          expect(await sameFile()).to.equal(true);
          expect(await fs.readFile(inFolder(), 'utf8')).to.equal('at the top');
        });
      });
    });
  });

  describe('currentCopy', () => {
    const NAMES = ['settings.json', 'file-mounts/settings.json'];
    const read = (module) => Promise.all(NAMES.map((name) => module.currentCopy(mount, name)));
    const apart = async () => {
      await fs.mkdir(path.join(mount, '.stfolder'));
      await withFolder();
      await fs.writeFile(atRoot(), 'at the top');
      await fs.writeFile(inFolder(), 'in the folder');
    };

    it('is the folder\'s file by either name while the two are one file, or only the folder has it', async () => {
      await withFolder();
      await fs.writeFile(inFolder(), '');
      expect(await read(bridging())).to.deep.equal([NAMES[1], NAMES[1]]);

      await fs.link(inFolder(), atRoot());
      expect(await read(bridging())).to.deep.equal([NAMES[1], NAMES[1]]);
    });

    it('is the copy that is the mount once they have come apart, by either name, and settles nothing', async () => {
      await apart();

      sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };
      expect(await read(bridging()), 'the name at the top changed last').to.deep.equal([NAMES[0], NAMES[0]]);

      sequences = { 'settings.json': 35, 'file-mounts/settings.json': 40 };
      expect(await read(bridging()), 'the folder\'s changed last').to.deep.equal([NAMES[1], NAMES[1]]);

      expect(commands).to.deep.equal([]);
      expect(await fs.readFile(atRoot(), 'utf8')).to.equal('at the top');
    });

    it('is the folder\'s where every holder keeps file mounts there, whatever changed last', async () => {
      await apart();
      sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };

      expect(await read(final())).to.deep.equal([NAMES[1], NAMES[1]]);
    });

    it('is the name at the top while both are changing', async () => {
      await apart();
      sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };
      unrecorded = [...NAMES];

      expect(await read(bridging())).to.deep.equal([NAMES[0], NAMES[0]]);
    });

    it('is the path asked for when it names no file mount', async () => {
      await apart();
      await fs.mkdir(path.join(mount, 'mods'));

      const asked = ['', 'mods', 'mods/settings.json', 'file-mounts', 'file-mounts/other.json', 'missing.json', 'mods/file-mounts/settings.json'];
      expect(await Promise.all(asked.map((name) => bridging().currentCopy(mount, name)))).to.deep.equal(asked);
    });
  });

  describe('emptyFilesIndexed', () => {
    const FILE = 'FILE_INFO_TYPE_FILE';
    const NAMES = ['settings.json', 'limits.conf'];
    let records;
    let globals;
    let failing;
    const withIndex = (floor) => proxyquire('../../ZelBack/src/services/appSystem/fileMounts', {
      config: { minimumFluxOSAllowedVersion: floor, fileMountsInFolderFrom: RELEASE },
      '../serviceHelper': { semverAtLeast: realServiceHelper.semverAtLeast },
      '../syncthingService': {
        getDbFile: async (folder, file) => {
          expect(folder).to.equal('fluxweb_shop');
          if (failing === file) throw new Error('syncthing did not answer');
          if (!records[file]) throw Object.assign(new Error('No such object in the index'), { httpStatus: 404 });
          return { local: records[file], global: globals[file] ?? records[file], availability: [] };
        },
      },
    });
    const emptyFile = { type: FILE, size: 0, deleted: false };
    const leftOut = { ...emptyFile, ignored: true, invalid: true };

    beforeEach(() => {
      records = {};
      globals = {};
      failing = null;
    });

    [['while an earlier release can hold the app', '8.25.0'], ['once every holder keeps them in the folder', RELEASE]].forEach(([when, floor]) => {
      describe(when, () => {
        const counted = (names = NAMES) => withIndex(floor).emptyFilesIndexed('fluxweb_shop', names);

        it('counts each under its name at the top alone, as an earlier release makes it', async () => {
          records = { 'settings.json': emptyFile, 'limits.conf': emptyFile };
          expect(await counted()).to.deep.equal({ local: 2, global: 2 });
        });

        it('counts each under both of its names', async () => {
          records = { 'file-mounts/settings.json': emptyFile, 'file-mounts/limits.conf': emptyFile, 'settings.json': emptyFile };
          expect(await counted()).to.deep.equal({ local: 3, global: 3 });
        });

        it('leaves out a name the ignore lines leave out, in the index that marks it so', async () => {
          records = { 'file-mounts/settings.json': emptyFile, 'settings.json': leftOut };
          globals = { 'settings.json': emptyFile };
          expect(await counted()).to.deep.equal({ local: 1, global: 2 });
          globals = {};
          expect(await counted()).to.deep.equal({ local: 1, global: 1 });
        });

        it('leaves out an empty file the specification does not name', async () => {
          records = { 'notes.txt': emptyFile, 'file-mounts/old.conf': emptyFile, 'settings.json': emptyFile };
          expect(await counted()).to.deep.equal({ local: 1, global: 1 });
        });
      });
    });

    it('leaves out a file with bytes, a deleted one and what is not a file', async () => {
      records = {
        'file-mounts/settings.json': { type: FILE, size: 12, deleted: false },
        'file-mounts/limits.conf': { type: FILE, size: 0, deleted: true },
        'limits.conf': { type: 'FILE_INFO_TYPE_DIRECTORY', size: 0, deleted: false },
      };
      expect(await withIndex(RELEASE).emptyFilesIndexed('fluxweb_shop', NAMES)).to.deep.equal({ local: 0, global: 0 });
    });

    it('counts this node\'s index and the cluster\'s apart', async () => {
      records = { 'file-mounts/settings.json': { type: FILE, size: 12, deleted: false }, 'file-mounts/limits.conf': emptyFile };
      globals = { 'file-mounts/settings.json': emptyFile };
      expect(await withIndex(RELEASE).emptyFilesIndexed('fluxweb_shop', NAMES)).to.deep.equal({ local: 1, global: 2 });
    });

    it('counts none for a volume without file mounts', async () => {
      records = { 'settings.json': emptyFile };
      expect(await withIndex(RELEASE).emptyFilesIndexed('fluxweb_shop', [])).to.deep.equal({ local: 0, global: 0 });
    });

    it('answers null when syncthing does not say of one file', async () => {
      failing = 'limits.conf';
      expect(await withIndex(RELEASE).emptyFilesIndexed('fluxweb_shop', NAMES)).to.equal(null);
    });
  });

  describe('secondNames', () => {
    it('names none without the folder, or with it empty', async () => {
      expect(await final().secondNames(mount)).to.deep.equal([]);
      await withFolder();
      expect(await final().secondNames(mount)).to.deep.equal([]);
    });

    it('names, of what the folder holds, the ones that are a plain file at the top too', async () => {
      await withFolder();
      await fs.writeFile(inFolder('settings.json'), '');
      await fs.link(inFolder('settings.json'), atRoot('settings.json'));
      await fs.writeFile(inFolder('unsettled.json'), '');
      await fs.writeFile(inFolder('mods'), '');
      await fs.mkdir(path.join(mount, 'mods'));

      expect(await final().secondNames(mount)).to.deep.equal(['settings.json']);
    });
  });

  describe('requirePlainFolderFiles', () => {
    it('passes plain files in a plain folder, and asks nothing for no names', async () => {
      await final().requirePlainFolderFiles(mount, []);
      await withFolder();
      await fs.writeFile(inFolder(), '');
      await final().requirePlainFolderFiles(mount, ['settings.json']);
    });

    it('refuses a folder, a link and nothing at all where a file belongs', async () => {
      await withFolder();
      await expect(final().requirePlainFolderFiles(mount, ['settings.json'])).to.be.rejectedWith('file-mounts/settings.json in the volume is not a plain file');
      await fs.mkdir(inFolder());
      await expect(final().requirePlainFolderFiles(mount, ['settings.json'])).to.be.rejectedWith('file-mounts/settings.json in the volume is not a plain file');
      await fs.rmdir(inFolder());
      await fs.symlink('/etc/hostname', inFolder());
      await expect(final().requirePlainFolderFiles(mount, ['settings.json'])).to.be.rejectedWith('file-mounts/settings.json in the volume is not a plain file');
    });

    it('refuses a link, and nothing, where the folder belongs, though a plain file is reached through it', async () => {
      await expect(final().requirePlainFolderFiles(mount, ['settings.json'])).to.be.rejectedWith('file-mounts in the volume is not a plain directory');
      await fs.mkdir(path.join(mount, 'elsewhere'));
      await fs.writeFile(path.join(mount, 'elsewhere', 'settings.json'), '');
      await fs.symlink('elsewhere', path.join(mount, 'file-mounts'));
      await expect(final().requirePlainFolderFiles(mount, ['settings.json'])).to.be.rejectedWith('file-mounts in the volume is not a plain directory');
    });
  });

  describe('holds', () => {
    it('is true for a name the folder holds a file for, with the name at the top free or a plain file', async () => {
      await withFolder();
      await fs.writeFile(inFolder(), '');
      expect(await final().holds(mount, 'settings.json')).to.equal(true);

      await fs.link(inFolder(), atRoot());
      expect(await final().holds(mount, 'settings.json')).to.equal(true);
    });

    it('is false for a name that is a folder at the top, whatever the folder holds', async () => {
      await withFolder();
      await fs.mkdir(path.join(mount, 'mods'));
      await fs.writeFile(inFolder('mods'), '');

      expect(await final().holds(mount, 'mods')).to.equal(false);
    });

    it('is false for a name the folder does not hold, and on a volume without the folder', async () => {
      await fs.writeFile(atRoot(), '');
      expect(await final().holds(mount, 'settings.json')).to.equal(false);

      await withFolder();
      expect(await final().holds(mount, 'settings.json')).to.equal(false);
    });

    it('asks nothing through a link where the folder belongs', async () => {
      await fs.mkdir(path.join(mount, 'elsewhere'));
      await fs.writeFile(path.join(mount, 'elsewhere', 'settings.json'), '');
      await fs.symlink('elsewhere', path.join(mount, 'file-mounts'));

      expect(await final().holds(mount, 'settings.json')).to.equal(false);
    });
  });

  describe('isMountFile', () => {
    it('is true only where a plain file of the name is at the volume\'s top', async () => {
      expect(await final().isMountFile(mount, 'settings.json')).to.equal(false);
      await fs.mkdir(path.join(mount, 'mods'));
      expect(await final().isMountFile(mount, 'mods')).to.equal(false);
      await fs.writeFile(atRoot(), '');
      expect(await final().isMountFile(mount, 'settings.json')).to.equal(true);
    });
  });

  describe('nameFollowsFolder', () => {
    beforeEach(async () => {
      await withFolder();
      await fs.writeFile(atRoot(), 'before');
      await fs.writeFile(inFolder(), 'replaced');
    });

    it('makes the name at the top the folder\'s file', async () => {
      await final().nameFollowsFolder(mount, 'settings.json', openTop);

      expect(await sameFile()).to.equal(true);
      expect(await fs.readFile(atRoot(), 'utf8')).to.equal('replaced');
      sinon.assert.calledOnce(openTop);
    });

    it('takes the folder\'s file on a bridging node too, whatever syncthing has seen so far', async () => {
      sequences = { 'settings.json': 40, 'file-mounts/settings.json': 35 };

      await bridging().nameFollowsFolder(mount, 'settings.json', openTop);

      expect(await fs.readFile(atRoot(), 'utf8')).to.equal('replaced');
    });

    it('does nothing to two names that are one file', async () => {
      await fs.rm(atRoot());
      await fs.link(inFolder(), atRoot());

      await final().nameFollowsFolder(mount, 'settings.json', openTop);

      expect(commands).to.deep.equal([]);
      sinon.assert.notCalled(openTop);
    });

    it('makes no name that is not there, and none for a file the folder holds as a link', async () => {
      await fs.rm(atRoot());
      await final().nameFollowsFolder(mount, 'settings.json', openTop);
      expect(await fs.lstat(atRoot()).catch(() => null)).to.equal(null);

      await fs.writeFile(atRoot(), 'before');
      await fs.rm(inFolder());
      await fs.symlink('/etc/hostname', inFolder());
      await final().nameFollowsFolder(mount, 'settings.json', openTop);
      expect(await fs.readFile(atRoot(), 'utf8')).to.equal('before');
      expect(commands).to.deep.equal([]);
    });
  });

  describe('fileMountsAmong, with a link where the folder belongs', () => {
    it('names the plain files at the top and asks nothing through the link', async () => {
      await fs.mkdir(path.join(mount, 'elsewhere'));
      await fs.writeFile(path.join(mount, 'elsewhere', 'mods'), '');
      await fs.symlink('elsewhere', path.join(mount, 'file-mounts'));
      await fs.mkdir(path.join(mount, 'mods'));
      await fs.writeFile(atRoot('old.json'), '');

      expect(await final().fileMountsAmong(mount, ['mods', 'old.json'])).to.deep.equal(['old.json']);
    });
  });

  describe('fileMountsAmong', () => {
    it('names the entries that are file mounts: a plain file at the top, or a name the folder holds', async () => {
      await withFolder();
      await fs.mkdir(path.join(mount, 'mods'));
      await fs.writeFile(atRoot('old.json'), '');
      await fs.writeFile(inFolder('kept.json'), '');
      await fs.symlink('/etc/hostname', inFolder('linked.json'));

      expect(await final().fileMountsAmong(mount, ['appdata', 'mods', 'old.json', 'kept.json', 'linked.json', 'gone']))
        .to.deep.equal(['old.json', 'kept.json', 'linked.json']);
    });
  });
});
