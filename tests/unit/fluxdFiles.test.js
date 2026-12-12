const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const tar = require('tar');

const log = require('../../ZelBack/src/lib/log');
const fluxdFiles = require('../../ZelBack/src/services/daemonService/fluxdFiles');

chai.use(chaiAsPromised);
const { expect } = chai;

// A file this test's user cannot own, and so is never fluxd's here.
const ROOTS_FILE = '/etc/passwd';

describe('fluxdFiles tests', () => {
  let dir;
  const uid = process.getuid();

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fluxd-files-')));
  });

  afterEach(async () => {
    sinon.restore();
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe('openFluxdFile', () => {
    const read = async ({ handle }) => {
      try {
        return await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
    };

    it('opens a regular file fluxd owns, with what it is', async () => {
      const file = path.join(dir, 'debug.log');
      await fs.writeFile(file, 'fluxd');
      const opened = await fluxdFiles.openFluxdFile(file, uid);
      expect(opened.stats.isFile()).to.equal(true);
      expect(opened.stats.uid).to.equal(uid);
      expect(await read(opened)).to.equal('fluxd');
    });

    it('refuses a file another user owns', async () => {
      const file = path.join(dir, 'debug.log');
      await fs.writeFile(file, 'fluxd');
      await expect(fluxdFiles.openFluxdFile(file, uid + 1)).to.be.rejectedWith(`fluxd's ${file} is not fluxd's: it belongs to uid ${uid}`);
    });

    it('takes a file of any owner where fluxd publishes none', async () => {
      expect((await fluxdFiles.openFluxdFile(ROOTS_FILE, null)).stats.uid).to.equal(0);
    });

    it('judges the file a link leads to, refusing one that is not fluxd\'s', async () => {
      const link = path.join(dir, 'debug.log');
      await fs.symlink(ROOTS_FILE, link);
      await expect(fluxdFiles.openFluxdFile(link, uid)).to.be.rejectedWith('belongs to uid 0');
    });

    it('judges the file a linked directory leads to, refusing one that is not fluxd\'s', async () => {
      await fs.symlink(path.dirname(ROOTS_FILE), path.join(dir, 'log'));
      await expect(fluxdFiles.openFluxdFile(path.join(dir, 'log', path.basename(ROOTS_FILE)), uid)).to.be.rejectedWith('belongs to uid 0');
    });

    it('opens fluxd\'s own file through a link fluxd keeps', async () => {
      const file = path.join(dir, 'debug-dated.log');
      await fs.writeFile(file, 'fluxd');
      await fs.symlink(file, path.join(dir, 'debug.log'));
      expect(await read(await fluxdFiles.openFluxdFile(path.join(dir, 'debug.log'), uid))).to.equal('fluxd');
    });

    it('refuses a directory', async () => {
      await expect(fluxdFiles.openFluxdFile(dir, uid)).to.be.rejectedWith(`fluxd's ${dir} is not a file`);
    });

    it('refuses a FIFO without waiting for a writer', async () => {
      const fifo = path.join(dir, 'debug.log');
      await execFile('mkfifo', [fifo]);
      await expect(fluxdFiles.openFluxdFile(fifo, uid)).to.be.rejectedWith(`fluxd's ${fifo} is not a file`);
    });

    it('refuses a file it cannot open, naming the file and why', async () => {
      const missing = path.join(dir, 'debug.log');
      await expect(fluxdFiles.openFluxdFile(missing, uid)).to.be.rejectedWith(`fluxd's ${missing} cannot be read: ENOENT`);
    });
  });

  describe('lastLines', () => {
    const tail = async (text, count, size = Buffer.byteLength(text)) => {
      const file = path.join(dir, 'debug.log');
      await fs.writeFile(file, text);
      const handle = await fs.open(file);
      try {
        return await fluxdFiles.lastLines(handle, size, count);
      } finally {
        await handle.close();
      }
    };

    it('answers the last lines, as tail -n prints them', async () => {
      expect(await tail('a\nb\nc\nd\n', 2)).to.equal('c\nd\n');
    });

    it('answers every line of a file with fewer', async () => {
      expect(await tail('a\nb\n', 5)).to.equal('a\nb\n');
    });

    it('answers a last line with no newline as it is', async () => {
      expect(await tail('a\nb\nc', 2)).to.equal('b\nc');
    });

    it('answers nothing for an empty file', async () => {
      expect(await tail('', 100)).to.equal('');
    });

    it('finds lines that start chunks back from the end', async () => {
      const long = 'x'.repeat(100 * 1024);
      expect(await tail(`first\n${long}\nlast\n`, 2)).to.equal(`${long}\nlast\n`);
    });

    it('reads only the size it is given, not what was written since', async () => {
      expect(await tail('a\nb\nwritten later\n', 1, 4)).to.equal('b\n');
    });
  });

  describe('chainTar', () => {
    const folders = ['determ_zelnodes', 'chainstate', 'blocks'];
    const big = Buffer.alloc(1024 * 1024 * 2 + 77, 'b');

    const chain = async () => {
      await Promise.all(folders.map((f) => fs.mkdir(path.join(dir, 'chain', f), { recursive: true })));
      await fs.mkdir(path.join(dir, 'chain', 'blocks', 'index'));
      await fs.writeFile(path.join(dir, 'chain', 'blocks', 'blk00000.dat'), big);
      await fs.writeFile(path.join(dir, 'chain', 'blocks', 'index', '000001.ldb'), 'index');
      await fs.writeFile(path.join(dir, 'chain', 'chainstate', 'CURRENT'), 'MANIFEST-000002\n');
      return path.join(dir, 'chain');
    };

    const archive = async (base, fluxdUid) => {
      const chunks = [];
      for await (const chunk of fluxdFiles.chainTar(base, folders, fluxdUid)) chunks.push(chunk);
      return Buffer.concat(chunks);
    };

    // What tar reads back from an archive: each entry's path and its contents.
    const entries = async (bytes) => {
      const out = path.join(dir, 'archive.tar');
      await fs.writeFile(out, bytes);
      const found = {};
      await tar.list({
        file: out,
        onReadEntry: (entry) => {
          const chunks = [];
          entry.on('data', (chunk) => chunks.push(chunk));
          entry.on('end', () => { found[entry.path] = entry.type === 'File' ? Buffer.concat(chunks) : entry.type; });
        },
      });
      return found;
    };

    it('archives every database, each file whole, as tar reads it back', async () => {
      const base = await chain();
      const found = await entries(await archive(base, uid));
      expect(Object.keys(found)).to.have.members([
        'determ_zelnodes/', 'chainstate/', 'chainstate/CURRENT', 'blocks/', 'blocks/index/',
        'blocks/blk00000.dat', 'blocks/index/000001.ldb',
      ]);
      expect(found['blocks/blk00000.dat'].equals(big)).to.equal(true);
      expect(found['blocks/index/000001.ldb'].toString()).to.equal('index');
      expect(found['chainstate/CURRENT'].toString()).to.equal('MANIFEST-000002\n');
    });

    it('archives the databases in the order given', async () => {
      const base = await chain();
      const order = [];
      const out = path.join(dir, 'archive.tar');
      await fs.writeFile(out, await archive(base, uid));
      await tar.list({ file: out, onReadEntry: (entry) => order.push(entry.path) });
      expect(order.filter((p) => folders.includes(p.slice(0, -1)))).to.eql(['determ_zelnodes/', 'chainstate/', 'blocks/']);
    });

    it('archives a folder kept elsewhere under its name, and not the one beside the chain', async () => {
      const base = await chain();
      await fs.writeFile(path.join(base, 'determ_zelnodes', 'CURRENT'), 'beside the chain');
      const other = path.join(dir, 'export');
      await fs.mkdir(path.join(other, 'determ_zelnodes'), { recursive: true });
      await fs.writeFile(path.join(other, 'determ_zelnodes', 'CURRENT'), 'written for an earlier release');
      const chunks = [];
      const given = [{ name: 'determ_zelnodes', base: other }, 'chainstate', 'blocks'];
      for await (const chunk of fluxdFiles.chainTar(base, given, uid)) chunks.push(chunk);
      const found = await entries(Buffer.concat(chunks));
      expect(found['determ_zelnodes/CURRENT'].toString()).to.equal('written for an earlier release');
      expect(found).to.have.property('chainstate/CURRENT');
    });

    it('leaves out a link to a file, and a link to a directory, and logs each', async () => {
      const base = await chain();
      await fs.symlink(ROOTS_FILE, path.join(base, 'blocks', 'passwd'));
      await fs.symlink(path.dirname(ROOTS_FILE), path.join(base, 'chainstate', 'etc'));
      const warn = sinon.stub(log, 'warn');
      const found = await entries(await archive(base, uid));
      expect(found).to.not.have.any.keys('blocks/passwd', 'chainstate/etc', 'chainstate/etc/');
      sinon.assert.calledWithMatch(warn, `leaves out ${path.join(base, 'blocks', 'passwd')}: not a file or directory`);
      sinon.assert.calledWithMatch(warn, `leaves out ${path.join(base, 'chainstate', 'etc')}: not a file or directory`);
    });

    it('leaves out a file swapped for a link to a file not fluxd\'s after it was looked at', async () => {
      const base = await chain();
      const swapped = path.join(base, 'chainstate', 'CURRENT');
      const realLstat = fs.lstat;
      sinon.stub(fs, 'lstat').callsFake(async (p) => {
        const stats = await realLstat(p);
        if (p === swapped) {
          await fs.rm(swapped);
          await fs.symlink(ROOTS_FILE, swapped);
        }
        return stats;
      });
      const warn = sinon.stub(log, 'warn');
      const bytes = await archive(base, uid);
      sinon.restore();
      const found = await entries(bytes);
      expect(found).to.not.have.key('chainstate/CURRENT');
      expect(found['blocks/index/000001.ldb'].toString()).to.equal('index');
      sinon.assert.calledWithMatch(warn, 'belongs to uid 0');
    });

    it('leaves out every entry not fluxd\'s, and logs each', async () => {
      const base = await chain();
      const warn = sinon.stub(log, 'warn');
      const found = await entries(await archive(base, uid + 1));
      expect(Object.keys(found)).to.have.members(['determ_zelnodes/', 'chainstate/', 'blocks/']);
      sinon.assert.calledWithMatch(warn, `leaves out ${path.join(base, 'blocks', 'index')}: it belongs to uid ${uid}, not fluxd`);
      sinon.assert.calledWithMatch(warn, `${path.join(base, 'chainstate', 'CURRENT')} is not fluxd's`);
    });

    it('archives every entry of any owner where fluxd publishes none', async () => {
      const base = await chain();
      const found = await entries(await archive(base, null));
      expect(found).to.include.keys('blocks/blk00000.dat', 'blocks/index/000001.ldb', 'chainstate/CURRENT');
    });

    it('fails the stream when a file shrinks while it is read', async () => {
      await fs.mkdir(path.join(dir, 'only', 'blocks'), { recursive: true });
      const file = path.join(dir, 'only', 'blocks', 'blk00000.dat');
      await fs.writeFile(file, big);
      const stream = fluxdFiles.chainTar(path.join(dir, 'only'), ['blocks'], uid);
      let chunks = 0;
      const drained = (async () => {
        for await (const chunk of stream) { // eslint-disable-line no-unused-vars
          chunks += 1;
          if (chunks === 3) await fs.truncate(file, 0);
        }
      })();
      await expect(drained).to.be.rejectedWith(`${file} shrank while it was streamed`);
    });
  });
});
