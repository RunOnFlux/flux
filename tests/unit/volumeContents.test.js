// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { expect } = require('chai');
const sinon = require('sinon');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const { syncthingIgnoreLines } = require('../../ZelBack/src/services/appSystem/volumeReservedNames');
const volumeContents = require('../../ZelBack/src/services/appMonitoring/volumeContents');

const refused = () => Object.assign(new Error('permission denied'), { code: 'EACCES' });

describe('what a volume holds, read from its directory', () => {
  let volume;
  let asRoot;

  // A volume as FluxOS builds one: syncthing's files, the backup folder and the
  // directory the app mounts, with the lines of a specification that has one ml: mount.
  const build = (lines = syncthingIgnoreLines(['cache'])) => {
    ['.stfolder', 'lost+found', 'backup', 'appdata', 'cache'].forEach((dir) => fs.mkdirSync(path.join(volume, dir)));
    if (lines) fs.writeFileSync(path.join(volume, '.stignore'), `${lines.join('\n')}\n`);
  };
  const write = (name, content = 'data') => {
    fs.mkdirSync(path.dirname(path.join(volume, name)), { recursive: true });
    fs.writeFileSync(path.join(volume, name), content);
  };

  beforeEach(() => {
    volume = fs.mkdtempSync(path.join(os.tmpdir(), 'volumecontents-'));
    asRoot = sinon.stub(serviceHelper, 'runCommand').resolves({ error: new Error('not asked in this test') });
  });

  afterEach(() => {
    sinon.restore();
    fs.rmSync(volume, { recursive: true, force: true });
  });

  describe('linesOnVolume', () => {
    it('answers the lines of the volume\'s own .stignore, without the blank ones', async () => {
      build(['/backup', '', '  /cache  ', '!/appdata']);

      expect(await volumeContents.linesOnVolume(volume)).to.deep.equal(['/backup', '/cache', '!/appdata']);
      sinon.assert.notCalled(asRoot);
    });

    it('answers no lines for a volume that carries no file', async () => {
      build(null);

      expect(await volumeContents.linesOnVolume(volume)).to.deep.equal([]);
    });

    it('reads as root a file this process is refused', async () => {
      build();
      sinon.stub(fs.promises, 'readFile').rejects(refused());
      asRoot.withArgs('cat', sinon.match({ runAsRoot: true, params: [path.join(volume, '.stignore')] })).resolves({ stdout: '/backup\n/cache\n' });

      expect(await volumeContents.linesOnVolume(volume)).to.deep.equal(['/backup', '/cache']);
    });

    it('answers null when the file cannot be read at all', async () => {
      build();
      sinon.stub(fs.promises, 'readFile').rejects(refused());

      expect(await volumeContents.linesOnVolume(volume)).to.equal(null);
    });
  });

  describe('volumeHoldsData', () => {
    it('is true for a file under the directory the app mounts', async () => {
      build();
      write('appdata/world/save.dat');

      expect(await volumeContents.volumeHoldsData(volume)).to.equal(true);
    });

    it('is false for a volume that holds only what FluxOS and syncthing make', async () => {
      build();
      write('backup/local/backup_app.tar.gz');
      write('.stfolder/.marker');
      fs.mkdirSync(path.join(volume, 'appdata', 'empty'), { recursive: true });

      expect(await volumeContents.volumeHoldsData(volume)).to.equal(false);
    });

    it('is false when the only file is under a directory the volume\'s own lines keep off the network', async () => {
      build();
      write('cache/blob');

      expect(await volumeContents.volumeHoldsData(volume)).to.equal(false);
    });

    it('counts that directory once the volume\'s lines no longer name it', async () => {
      build(syncthingIgnoreLines([]));
      write('cache/blob');

      expect(await volumeContents.volumeHoldsData(volume)).to.equal(true);
    });

    it('does not count the temporary file of a pull', async () => {
      build();
      write('appdata/.syncthing.save.dat.tmp');

      expect(await volumeContents.volumeHoldsData(volume)).to.equal(false);
    });

    it('does not count an empty file at the top, which a file mount is made as, and counts one below it', async () => {
      build();
      write('config.yml', '');
      expect(await volumeContents.volumeHoldsData(volume)).to.equal(false);

      write('appdata/config.yml', '');
      expect(await volumeContents.volumeHoldsData(volume)).to.equal(true);
    });

    it('is null when the volume\'s lines cannot be read', async () => {
      build();
      write('appdata/save.dat');
      sinon.stub(fs.promises, 'readFile').rejects(refused());

      expect(await volumeContents.volumeHoldsData(volume)).to.equal(null);
    });

    describe('with a directory this process is refused', () => {
      const closed = () => path.join(volume, 'appdata');
      const find = () => asRoot.withArgs('find', sinon.match({ runAsRoot: true }));

      beforeEach(() => {
        build();
        sinon.stub(fs.promises, 'readdir').callThrough().withArgs(closed(), sinon.match.any).rejects(refused());
      });

      it('is true when root finds a file in it', async () => {
        find().resolves({ stdout: `${closed()}/save.dat\n` });

        expect(await volumeContents.volumeHoldsData(volume)).to.equal(true);
        expect(find().firstCall.args[1].params[0]).to.equal(closed());
      });

      it('is false when root finds none', async () => {
        find().resolves({ stdout: '' });

        expect(await volumeContents.volumeHoldsData(volume)).to.equal(false);
      });

      it('is null when root cannot read it either', async () => {
        find().resolves({ error: new Error('Input/output error') });

        expect(await volumeContents.volumeHoldsData(volume)).to.equal(null);
      });
    });
  });
});
