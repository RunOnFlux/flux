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
      return { error: null, stdout: '', stderr: '' };
    });
  });

  afterEach(async () => {
    sinon.restore();
    await fs.rm(mount, { recursive: true, force: true });
  });

  describe('fixTopLevel', () => {
    it('makes the node\'s folders, then sets the flag', async () => {
      await volumeTopLevel.fixTopLevel(mount);

      expect((await fs.readdir(mount)).sort()).to.deep.equal(['.flux-op', 'appdata', 'backup']);
      expect(commands.map(([command]) => command)).to.deep.equal(['chattr', 'mkdir', 'chattr']);
      expect(flagCommands()).to.deep.equal([`-i ${mount}`, `+i ${mount}`]);
      expect(commands.every(([, params]) => Array.isArray(params))).to.equal(true);
    });

    it('only sets the flag on a volume that has the node\'s folders', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup'));

      await volumeTopLevel.fixTopLevel(mount);

      expect(flagCommands()).to.deep.equal([`+i ${mount}`]);
    });

    it('leaves what an owner put at one of the node\'s names as it is', async () => {
      await fs.symlink('/somewhere', path.join(mount, 'backup'));

      await volumeTopLevel.fixTopLevel(mount);

      expect(await fs.readlink(path.join(mount, 'backup'))).to.equal('/somewhere');
      expect(commands.filter(([command]) => command === 'mkdir').map(([, params]) => params)).to.deep.equal([[path.join(mount, '.flux-op')]]);
    });

    it('throws when the filesystem does not take the flag', async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup'));
      serviceHelper.runCommand.resolves({ error: new Error('Operation not supported'), stdout: '', stderr: '' });

      await expect(volumeTopLevel.fixTopLevel(mount)).to.be.rejectedWith(`The top folder of ${path.basename(mount)} could not be fixed: Operation not supported`);
    });
  });

  describe('withTopLevelOpen', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(mount, '.flux-op'));
      await fs.mkdir(path.join(mount, 'backup'));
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
      await fs.mkdir(path.join(mount, 'backup'));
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
      await fs.mkdir(path.join(mount, 'backup'));
      serviceHelper.runCommand.resolves({ error: new Error('Operation not supported'), stdout: '', stderr: '' });
      const work = sinon.stub().resolves();

      await expect(volumeTopLevel.whileTopLevelsFixed([mount], work)).to.be.rejectedWith('could not be fixed');

      sinon.assert.notCalled(work);
    });
  });
});
