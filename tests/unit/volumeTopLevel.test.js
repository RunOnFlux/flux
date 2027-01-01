// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const volumeTopLevel = require('../../ZelBack/src/services/appSystem/volumeTopLevel');
const fileMounts = require('../../ZelBack/src/services/appSystem/fileMounts');

chai.use(chaiAsPromised);
const { expect } = chai;

// On a real folder standing for a mounted volume. The flag itself is the
// filesystem's and needs root, so the commands that set it are recorded and the
// folders they would make are made.
describe('volumeTopLevel tests', () => {
  let mount;
  let commands;

  const flagCommands = () => commands.filter(([command]) => command === 'chattr').map(([, params]) => params.join(' '));
  const until = async (happened) => {
    // eslint-disable-next-line no-await-in-loop
    while (!happened()) await new Promise((resolve) => { setImmediate(resolve); });
  };

  beforeEach(async () => {
    mount = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxtoplevel-'));
    await fs.mkdir(path.join(mount, 'appdata'));
    commands = [];
    sinon.stub(serviceHelper, 'runCommand').callsFake(async (command, { params }) => {
      commands.push([command, params]);
      if (command === 'mkdir') await Promise.all(params.map((folder) => fs.mkdir(folder)));
      // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
      if (command === 'install') for (const folder of params.slice(params.indexOf('-g') + 2)) await fs.mkdir(folder);
      return { error: null, stdout: '', stderr: '' };
    });
  });

  afterEach(async () => {
    sinon.restore();
    await fs.rm(mount, { recursive: true, force: true });
  });

  describe('settleTopLevel', () => {
    it('makes the node\'s folders, then sets the flag', async () => {
      await volumeTopLevel.settleTopLevel(mount);

      expect((await fs.readdir(mount)).sort()).to.deep.equal(['.flux-op', 'appdata', 'backup']);
      expect((await fs.readdir(path.join(mount, 'backup'))).sort()).to.deep.equal(['local', 'remote']);
      expect(commands.map(([command]) => command)).to.deep.equal(['chattr', 'mkdir', 'install', 'chattr']);
      expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
      expect(commands.every(([, params]) => Array.isArray(params))).to.equal(true);
    });

    it('only sets the flag on a volume that has the node\'s folders', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));

      await volumeTopLevel.settleTopLevel(mount);

      expect(flagCommands()).to.deep.equal([`+i ${mount}`]);
    });

    it('leaves what an owner put at one of the node\'s names as it is', async () => {
      await fs.symlink('/somewhere', path.join(mount, 'backup'));

      await volumeTopLevel.settleTopLevel(mount);

      expect(await fs.readlink(path.join(mount, 'backup'))).to.equal('/somewhere');
      expect(commands.filter(([command]) => command === 'mkdir').map(([, params]) => params)).to.deep.equal([[path.join(mount, '.flux-op')]]);
      expect(commands.filter(([command]) => command === 'install'), 'folders made through a name that is a link').to.deep.equal([]);
    });

    it('makes the backup folders as the account FluxOS runs under, and the staging folder as root', async () => {
      await volumeTopLevel.settleTopLevel(mount);

      const owner = ['-o', String(process.getuid()), '-g', String(process.getgid())];
      expect(commands.find(([command]) => command === 'install')[1]).to.deep.equal([
        '-d', '-m', '755', ...owner, ...['backup', 'backup/local', 'backup/remote'].map((name) => path.join(mount, name)),
      ]);
      expect(commands.find(([command]) => command === 'mkdir')[1]).to.deep.equal([path.join(mount, '.flux-op')]);
    });

    it('makes only the backup folder a volume lacks', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });

      await volumeTopLevel.settleTopLevel(mount);

      expect(commands.filter(([command]) => command === 'mkdir')).to.deep.equal([]);
      expect(commands.find(([command]) => command === 'install')[1].at(-1)).to.equal(path.join(mount, 'backup', 'remote'));
      expect(commands.find(([command]) => command === 'install')[1]).to.not.include(path.join(mount, 'backup', 'local'));
    });

    it('makes nothing in a backup folder whose name an owner took', async () => {
      await fs.mkdir(path.join(mount, 'backup'));
      await fs.symlink('/somewhere', path.join(mount, 'backup', 'local'));

      await volumeTopLevel.settleTopLevel(mount);

      expect(await fs.readlink(path.join(mount, 'backup', 'local'))).to.equal('/somewhere');
      expect(commands.find(([command]) => command === 'install')[1].slice(7)).to.deep.equal([path.join(mount, 'backup', 'remote')]);
    });

    it('throws when the filesystem does not take the flag', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
      serviceHelper.runCommand.resolves({ error: new Error('Operation not supported'), stdout: '', stderr: '' });

      await expect(volumeTopLevel.settleTopLevel(mount)).to.be.rejectedWith(`The top folder of ${path.basename(mount)} could not be fixed: Operation not supported`);
    });
  });

  describe('a volume with no room for the node\'s folders', () => {
    const NO_ROOM = { error: new Error('mkdir: cannot create directory: No space left on device'), stdout: '', stderr: '' };
    let full;

    // nothing can be made in it while it is full; the flag is the filesystem's and still takes
    beforeEach(() => {
      full = true;
      serviceHelper.runCommand.callsFake(async (command, { params }) => {
        commands.push([command, params]);
        if (command === 'chattr') return { error: null, stdout: '', stderr: '' };
        if (full) return NO_ROOM;
        if (command === 'mkdir') await Promise.all(params.map((folder) => fs.mkdir(folder)));
        // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
        if (command === 'install') for (const folder of params.slice(params.indexOf('-g') + 2)) await fs.mkdir(folder);
        return { error: null, stdout: '', stderr: '' };
      });
    });

    it('has its top folder fixed at rest all the same', async () => {
      await volumeTopLevel.settleTopLevel(mount);

      expect(await fs.readdir(mount)).to.deep.equal(['appdata']);
      expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
    });

    it('is fixed for a start, and the start is made', async () => {
      let started = false;

      await volumeTopLevel.whileTopLevelsFixed([mount], async () => {
        expect(flagCommands().at(-1), 'the flag as the start reads the top folder').to.equal(`+i ${mount}`);
        started = true;
      });

      expect(started).to.equal(true);
    });

    it('still answers that its top folder could not be fixed when the flag does not take', async () => {
      serviceHelper.runCommand.callsFake(async (command, { params }) => {
        commands.push([command, params]);
        if (command === 'chattr' && params[0] === '+i') return { error: new Error('Operation not supported'), stdout: '', stderr: '' };
        return command === 'chattr' ? { error: null, stdout: '', stderr: '' } : NO_ROOM;
      });

      await expect(volumeTopLevel.settleTopLevel(mount)).to.be.rejectedWith('could not be fixed');
    });

    it('is started on without the folders being tried: its top folder is not opened', async () => {
      await volumeTopLevel.settleTopLevel(mount);
      commands = [];

      await volumeTopLevel.whileTopLevelsFixed([mount], async () => {});

      expect(commands).to.deep.equal([['chattr', ['+i', mount]]]);
    });

    it('gets the folders at a later settle, once there is room', async () => {
      await volumeTopLevel.settleTopLevel(mount);
      full = false;

      await volumeTopLevel.settleTopLevel(mount);

      expect((await fs.readdir(mount)).sort()).to.deep.equal(['.flux-op', 'appdata', 'backup']);
      expect(flagCommands().at(-1)).to.equal(`+i ${mount}`);
    });

    describe('asked for the folders by what is about to use one', () => {
      it('refuses for want of room, its top folder fixed again', async () => {
        await expect(volumeTopLevel.requireNodeFolders(mount)).to.be.rejectedWith('could not be made');

        expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
      });

      it('makes them once there is room, with the top folder lifted for it and fixed after', async () => {
        await volumeTopLevel.settleTopLevel(mount);
        full = false;
        commands = [];

        await volumeTopLevel.requireNodeFolders(mount);

        expect((await fs.readdir(mount)).sort()).to.deep.equal(['.flux-op', 'appdata', 'backup']);
        expect((await fs.readdir(path.join(mount, 'backup'))).sort()).to.deep.equal(['local', 'remote']);
        expect(commands.map(([command]) => command)).to.deep.equal(['chattr', 'mkdir', 'install', 'chattr']);
        expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
      });

      it('makes them in the turn of work that already holds the volume', async () => {
        full = false;

        await volumeTopLevel.withTopLevelOpen(mount, () => volumeTopLevel.requireNodeFolders(mount));

        expect((await fs.readdir(mount)).sort()).to.deep.equal(['.flux-op', 'appdata', 'backup']);
        expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
      });

      it('takes a turn of its own when the work that asks outlived the turn it began in', async () => {
        let leftRunning;
        let turnOver;
        const over = new Promise((resolve) => { turnOver = resolve; });
        await volumeTopLevel.withTopLevelOpen(mount, async () => {
          leftRunning = over.then(() => volumeTopLevel.requireNodeFolders(mount));
        });
        full = false;
        commands = [];

        turnOver();
        await leftRunning;

        expect((await fs.readdir(mount)).sort()).to.deep.equal(['.flux-op', 'appdata', 'backup']);
        expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
      });
    });
  });

  describe('a volume that has the node\'s folders, asked for them', () => {
    it('is left as it is: no command runs', async () => {
      await volumeTopLevel.settleTopLevel(mount);
      commands = [];

      await volumeTopLevel.requireNodeFolders(mount);

      expect(commands).to.deep.equal([]);
    });
  });

  describe('withTopLevelOpen', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
    });

    it('lifts the flag for the work and sets it again after', async () => {
      const seen = [];

      const result = await volumeTopLevel.withTopLevelOpen(mount, async () => {
        seen.push(...flagCommands());
        return 'made';
      });

      expect(result).to.equal('made');
      expect(seen).to.deep.equal([`-i ${mount}`]);
      expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
    });

    it('sets the flag again when the work throws', async () => {
      await expect(volumeTopLevel.withTopLevelOpen(mount, async () => { throw new Error('no room'); })).to.be.rejectedWith('no room');

      expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
    });

    it('runs no work when the flag could not be lifted', async () => {
      serviceHelper.runCommand.resolves({ error: new Error('Operation not permitted'), stdout: '', stderr: '' });
      const work = sinon.stub().resolves();

      await expect(volumeTopLevel.withTopLevelOpen(mount, work)).to.be.rejectedWith('could not be opened');

      sinon.assert.notCalled(work);
    });
  });

  describe('turns on one volume', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
    });

    it('a start reads the top folder with the flag on, however a write there is timed', async () => {
      let finishWrite;
      const writing = new Promise((resolve) => { finishWrite = resolve; });
      const open = volumeTopLevel.withTopLevelOpen(mount, () => writing);
      const flagsAtStart = [];
      const started = volumeTopLevel.whileTopLevelsFixed([mount], async () => { flagsAtStart.push(...flagCommands()); });

      // the write holds the top folder open: the start has not read it
      await until(() => flagCommands().length === 1);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(flagsAtStart).to.deep.equal([]);

      finishWrite();
      await Promise.all([open, started]);

      expect(flagsAtStart.at(-1)).to.equal(`+i ${mount}`);
    });

    it('a write there waits for a start that has read it to return', async () => {
      let finishStart;
      const starting = new Promise((resolve) => { finishStart = resolve; });
      const started = volumeTopLevel.whileTopLevelsFixed([mount], () => starting);
      const work = sinon.stub().resolves();
      const open = volumeTopLevel.withTopLevelOpen(mount, work);

      await until(() => flagCommands().length === 1);
      await new Promise((resolve) => { setImmediate(resolve); });
      sinon.assert.notCalled(work);
      expect(flagCommands()).to.deep.equal([`+i ${mount}`]);

      finishStart();
      await Promise.all([started, open]);

      sinon.assert.calledOnce(work);
    });

    it('a turn that threw does not hold the next one', async () => {
      await volumeTopLevel.withTopLevelOpen(mount, async () => { throw new Error('first'); }).catch(() => {});

      expect(await volumeTopLevel.withTopLevelOpen(mount, async () => 'second')).to.equal('second');
    });
  });

  describe('whileTopLevelsFixed', () => {
    it('fixes every volume named, each once, before the work', async () => {
      const other = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxtoplevel-'));
      try {
        const work = sinon.stub().callsFake(async () => flagCommands().slice());

        const before = await volumeTopLevel.whileTopLevelsFixed([mount, other, mount], work);

        expect(before.filter((flag) => flag.startsWith('+i')).sort()).to.deep.equal([`+i ${mount}`, `+i ${other}`].sort());
        sinon.assert.calledOnce(work);
      } finally {
        await fs.rm(other, { recursive: true, force: true });
      }
    });

    it('runs the work as it is for a container that binds no volume', async () => {
      expect(await volumeTopLevel.whileTopLevelsFixed([], async () => 'started')).to.equal('started');
      expect(commands).to.deep.equal([]);
    });

    it('runs no work when a top folder could not be fixed', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
      serviceHelper.runCommand.resolves({ error: new Error('Operation not supported'), stdout: '', stderr: '' });
      const work = sinon.stub().resolves();

      await expect(volumeTopLevel.whileTopLevelsFixed([mount], work)).to.be.rejectedWith('could not be fixed');

      sinon.assert.notCalled(work);
    });

    it('hands each volume to what runs before its fix, in its turn, able to open its top folder', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
      const seen = [];

      await volumeTopLevel.whileTopLevelsFixed([mount], async () => { seen.push('work', ...flagCommands()); }, async (volume, openTop) => {
        seen.push(`before ${volume}`, ...flagCommands());
        await openTop();
      });

      expect(seen).to.deep.equal([`before ${mount}`, 'work', `-i ${mount}`, `+i ${mount}`]);
    });

    it('fixes again a top folder that what runs before the fix opened and then threw', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
      const work = sinon.stub().resolves();

      await expect(volumeTopLevel.whileTopLevelsFixed([mount], work, async (volume, openTop) => {
        await openTop();
        throw new Error('settings.json in the volume is not a plain file');
      })).to.be.rejectedWith('not a plain file');

      sinon.assert.notCalled(work);
      expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
    });

    it('fixes again a top folder the work\'s own start left fixed, when the work throws', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));

      await expect(volumeTopLevel.whileTopLevelsFixed([mount], async () => { throw new Error('docker said no'); }, async (volume, openTop) => { await openTop(); }))
        .to.be.rejectedWith('docker said no');

      expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
    });

    it('runs no work when what runs before the fix throws', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
      const work = sinon.stub().resolves();

      await expect(volumeTopLevel.whileTopLevelsFixed([mount], work, async () => { throw new Error('settings.json in the volume is not a plain file'); }))
        .to.be.rejectedWith('not a plain file');

      sinon.assert.notCalled(work);
    });
  });

  describe('a turn that could not put the folder at rest', () => {
    it('answers what the work threw, not the failed undoing', async () => {
      let calls = 0;
      serviceHelper.runCommand.callsFake(async (command, { params }) => {
        commands.push([command, params]);
        calls += 1;
        return { error: calls > 1 ? new Error('Operation not permitted') : null, stdout: '', stderr: '' };
      });

      await expect(volumeTopLevel.withTopLevelOpen(mount, async () => { throw new Error('the write failed'); })).to.be.rejectedWith('the write failed');
    });

    it('answers that the folder could not be fixed, when the work returned', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
      let calls = 0;
      serviceHelper.runCommand.callsFake(async (command, { params }) => {
        commands.push([command, params]);
        calls += 1;
        return { error: calls > 1 ? new Error('Operation not permitted') : null, stdout: '', stderr: '' };
      });

      await expect(volumeTopLevel.withTopLevelOpen(mount, async () => 'done')).to.be.rejectedWith('could not be fixed');
    });
  });

  describe('withTopLevel', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
    });

    it('leaves the flag alone for work that never asks to open the top folder', async () => {
      expect(await volumeTopLevel.withTopLevel(mount, async () => 'looked')).to.equal('looked');

      expect(commands).to.deep.equal([]);
    });

    it('lifts the flag once however often the work asks, and sets it again after', async () => {
      await volumeTopLevel.withTopLevel(mount, async (openTop) => {
        await openTop();
        await openTop();
      });

      expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
    });
  });

  // While a node on an earlier release can hold an app, a volume with file
  // mounts replicates them by their names at the top.
  describe('a volume with file mounts', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
      await fs.mkdir(path.join(mount, 'file-mounts'));
      await fs.writeFile(path.join(mount, 'file-mounts', 'settings.json'), '');
    });

    describe('while an earlier release can hold the app', () => {
      beforeEach(() => sinon.stub(fileMounts, 'keptInFolder').returns(false));

      it('is open at rest', async () => {
        await volumeTopLevel.settleTopLevel(mount);

        expect(flagCommands()).to.deep.equal([`-i ${mount}`]);
      });

      it('is open at rest before any file has come into the folder', async () => {
        await fs.rm(path.join(mount, 'file-mounts', 'settings.json'));

        await volumeTopLevel.settleTopLevel(mount);

        expect(flagCommands()).to.deep.equal([`-i ${mount}`]);
      });

      it('is fixed for a start and open again once it returns, also when it throws', async () => {
        const during = [];
        await volumeTopLevel.whileTopLevelsFixed([mount], async () => { during.push(...flagCommands()); });

        expect(during).to.deep.equal([`+i ${mount}`]);
        expect(flagCommands()).to.deep.equal([`+i ${mount}`, `-i ${mount}`]);

        commands.length = 0;
        await expect(volumeTopLevel.whileTopLevelsFixed([mount], async () => { throw new Error('docker said no'); })).to.be.rejectedWith('docker said no');
        expect(flagCommands()).to.deep.equal([`+i ${mount}`, `-i ${mount}`]);
      });

      it('is left open by a write of the node itself, which lifts the flag once', async () => {
        await volumeTopLevel.withTopLevelOpen(mount, async () => {});

        expect(flagCommands()).to.deep.equal([`-i ${mount}`]);
      });
    });

    describe('once every holder keeps them in the folder', () => {
      beforeEach(() => sinon.stub(fileMounts, 'keptInFolder').returns(true));

      it('is fixed at rest', async () => {
        await volumeTopLevel.settleTopLevel(mount);

        expect(flagCommands()).to.deep.equal([`+i ${mount}`]);
      });

      it('stays fixed after a start', async () => {
        await volumeTopLevel.whileTopLevelsFixed([mount], async () => {});

        expect(flagCommands()).to.deep.equal([`+i ${mount}`]);
      });
    });
  });

  describe('a volume without file mounts, while an earlier release can hold the app', () => {
    it('is fixed at rest and stays fixed after a start', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
      sinon.stub(fileMounts, 'keptInFolder').returns(false);

      await volumeTopLevel.settleTopLevel(mount);
      await volumeTopLevel.whileTopLevelsFixed([mount], async () => {});

      expect(flagCommands()).to.deep.equal([`+i ${mount}`, `+i ${mount}`]);
    });
  });

  // A node that only receives a volume's folder adds nothing to it, so a volume an
  // earlier release made has no file-mounts folder there until syncthing makes it.
  describe('restAsSpecified', () => {
    const fileMountsFolder = () => path.join(mount, 'file-mounts');

    beforeEach(async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup', 'local'), { recursive: true });
      await fs.mkdir(path.join(mount, 'backup', 'remote'));
    });

    [
      { floor: 'while an earlier release can hold the app', keptInFolder: false, onceTheFolderHasCome: 'stays open' },
      { floor: 'once every holder keeps file mounts in the folder', keptInFolder: true, onceTheFolderHasCome: 'is fixed' },
    ].forEach(({ floor, keptInFolder, onceTheFolderHasCome }) => {
      describe(floor, () => {
        beforeEach(async () => {
          sinon.stub(fileMounts, 'keptInFolder').returns(keptInFolder);
          await volumeTopLevel.settleTopLevel(mount);
          expect(flagCommands(), 'before the specification is read').to.deep.equal([`+i ${mount}`]);
          commands.length = 0;
        });

        it(`opens a volume the specification gives file mounts and that has no folder for them, and ${onceTheFolderHasCome} once it has`, async () => {
          await volumeTopLevel.restAsSpecified(mount, true);
          expect(flagCommands()).to.deep.equal([`-i ${mount}`]);

          commands.length = 0;
          await fs.mkdir(fileMountsFolder());
          await volumeTopLevel.restAsSpecified(mount, true);
          expect(flagCommands()).to.deep.equal(keptInFolder ? [`+i ${mount}`] : []);
        });

        it('has such a volume open again after a start', async () => {
          await volumeTopLevel.restAsSpecified(mount, true);
          commands.length = 0;

          await volumeTopLevel.whileTopLevelsFixed([mount], async () => {});

          expect(flagCommands()).to.deep.equal([`+i ${mount}`, `-i ${mount}`]);
        });

        it('leaves a volume without file mounts fixed, and runs nothing', async () => {
          await volumeTopLevel.restAsSpecified(mount, false);

          expect(commands).to.deep.equal([]);
        });

        it('fixes a volume whose specification no longer gives it file mounts', async () => {
          await volumeTopLevel.restAsSpecified(mount, true);
          commands.length = 0;

          await volumeTopLevel.restAsSpecified(mount, false);

          expect(flagCommands()).to.deep.equal([`+i ${mount}`]);
        });

        it('runs nothing again for a volume left as it is specified', async () => {
          await volumeTopLevel.restAsSpecified(mount, true);
          commands.length = 0;

          await volumeTopLevel.restAsSpecified(mount, true);

          expect(commands).to.deep.equal([]);
        });

        it('asks again for a volume whose flag did not take', async () => {
          serviceHelper.runCommand.withArgs('chattr').resolves({ error: new Error('Operation not supported') });
          await expect(volumeTopLevel.restAsSpecified(mount, true)).to.be.rejectedWith('could not be opened');

          serviceHelper.runCommand.withArgs('chattr').callsFake(async (command, { params }) => {
            commands.push([command, params]);
            return { error: null, stdout: '', stderr: '' };
          });
          commands.length = 0;
          await volumeTopLevel.restAsSpecified(mount, true);

          expect(flagCommands()).to.deep.equal([`-i ${mount}`]);
        });
      });
    });
  });
});
