const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fsCallback = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buffer } = require('node:stream/consumers');
const zlib = require('node:zlib');
const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');
const ZipStream = require('zip-stream').default;

const log = require('../../ZelBack/src/lib/log');
const { zipFolder } = require('../../ZelBack/src/services/utils/folderZip');
const { requireOpenDescriptorPaths } = require('./kernelTestHelper');

chai.use(chaiAsPromised);
const { expect } = chai;

// Makes a named pipe, which the zip cannot hold.
require('./realCommands').runsPrograms(__filename, ['mkfifo']);

/** What a zip holds, read from its central directory: name to mode and contents. */
function contentsOf(zip) {
  const found = {};
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left -= 1) {
    const [nameLength, extra, comment] = [28, 30, 32].map((field) => zip.readUInt16LE(at + field));
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + zip.readUInt32LE(at + 20));
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    expect(found, `${name} is in the zip twice`).to.not.have.property(name);
    found[name] = {
      mode: zip.readUInt16LE(at + 40),
      text: (zip.readUInt16LE(at + 10) === 8 ? zlib.inflateRawSync(body) : body).toString(),
    };
    at += 46 + nameLength + extra + comment;
  }
  return found;
}

/**
 * The zip zip-stream writes of a folder, walked in the order zipFolder walks it:
 * the reference for the bytes a node sends.
 */
async function referenceZip(folder) {
  const zip = new ZipStream();
  const done = buffer(zip);
  const add = (source, data) => new Promise((resolve, reject) => {
    zip.entry(source, data, (error) => (error ? reject(error) : resolve()));
  });
  const walk = async (at, prefix) => {
    for (const entry of await fs.readdir(at, { withFileTypes: true, encoding: 'buffer' })) {
      const file = Buffer.concat([at, Buffer.from('/'), entry.name]);
      const name = `${prefix}${entry.name}`;
      const stats = await fs.lstat(file);
      const data = { name, mode: stats.mode & 0o7777, date: stats.mtime };
      if (stats.isDirectory()) {
        await add(Buffer.alloc(0), { ...data, name: `${name}/`, type: 'directory' });
        await walk(file, `${name}/`);
      } else if (stats.isSymbolicLink()) {
        await add(Buffer.alloc(0), { ...data, type: 'symlink', linkname: await fs.readlink(file) });
      } else {
        await add(fsCallback.createReadStream(file), data);
      }
    }
  };
  await walk(Buffer.from(folder), '');
  zip.finalize();
  return done;
}

describe('folderZip tests', () => {
  before(requireOpenDescriptorPaths);

  let dir;

  const put = async (name, text = name) => {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  };
  const zipped = async (...args) => contentsOf(await buffer(zipFolder(dir, dir, ...args)));

  // Every handle the zip opens, so that a test can ask whether it is closed.
  const openHandles = () => {
    const handles = [];
    const open = fs.open.bind(fs);
    sinon.stub(fs, 'open').callsFake(async (...args) => {
      const handle = await open(...args);
      handles.push(handle);
      return handle;
    });
    return handles;
  };

  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folder-zip-')); });
  afterEach(async () => {
    sinon.restore();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('holds every file, directory and link, with its mode', async () => {
    await put('a.txt', 'a');
    await put('sub/deep/b.txt', 'b');
    await put('empty.txt', '');
    await fs.mkdir(path.join(dir, 'nothing'));
    await fs.chmod(path.join(dir, 'a.txt'), 0o750);
    await fs.symlink('../a.txt', path.join(dir, 'sub', 'link'));

    const found = await zipped();

    expect(found).to.have.all.keys('a.txt', 'sub/', 'sub/deep/', 'sub/deep/b.txt', 'sub/link', 'empty.txt', 'nothing/');
    expect(found['a.txt']).to.deep.equal({ mode: 0o100750, text: 'a' });
    expect(found['sub/deep/b.txt'].text).to.equal('b');
    expect(found['empty.txt'].text).to.equal('');
    expect(found['sub/link'].text).to.equal('../a.txt');
    expect(found['sub/link'].mode & 0o170000).to.equal(0o120000); // eslint-disable-line no-bitwise
  });

  it('is a whole zip for an empty folder, and for one that is not there', async () => {
    expect(await zipped()).to.deep.equal({});
    expect(contentsOf(await buffer(zipFolder(path.join(dir, 'gone'), dir)))).to.deep.equal({});
  });

  it('leaves out what it is told not to keep, and everything under it', async () => {
    await put('keep/reserved/x');
    await put('reserved/y');

    const found = await zipped((name) => name.split('/')[0] !== 'reserved');

    expect(found).to.have.all.keys('keep/', 'keep/reserved/', 'keep/reserved/x');
  });

  it('leaves out a named pipe, says so, and goes on', async () => {
    const warn = sinon.stub(log, 'warn');
    await put('after');
    await put('before');
    execFileSync('mkfifo', [path.join(dir, 'between')]);

    expect(await zipped()).to.have.all.keys('after', 'before');
    sinon.assert.calledOnceWithMatch(warn, 'between: not a file, a directory or a link');
  });

  it('is the same bytes zip-stream writes for the same folder', async () => {
    await put('text.txt', 'line\n'.repeat(50000));
    await put('random.bin', crypto.randomBytes(300 * 1024));
    await put('empty', '');
    await put('sub/deep/ünïcode.txt', 'u');
    await fs.mkdir(path.join(dir, 'nothing'));
    await fs.symlink('../text.txt', path.join(dir, 'sub', 'link'));
    await fs.chmod(path.join(dir, 'random.bin'), 0o4751);
    const times = {
      'text.txt': '2021-03-04T05:06:07Z',
      'random.bin': '1975-01-01T00:00:00Z',
      empty: '2050-06-01T00:00:00Z',
      'sub/deep/ünïcode.txt': '2043-12-31T23:59:59Z',
      'sub/deep': '2000-02-29T12:00:01Z',
      nothing: '1999-12-31T23:59:58Z',
      sub: '2010-10-10T10:10:10Z',
    };
    for (const [name, time] of Object.entries(times)) {
      await fs.utimes(path.join(dir, name), new Date(time), new Date(time));
    }
    await fs.lutimes(path.join(dir, 'sub', 'link'), new Date('2015-05-05T05:05:05Z'), new Date('2015-05-05T05:05:05Z'));

    const ours = await buffer(zipFolder(dir, dir));

    expect(ours.equals(await referenceZip(dir))).to.equal(true);
  });

  it('holds no more than a bounded amount, however many entries it has', async () => {
    // A central directory of about 300 KB, in names as long as a name can be.
    await Promise.all(Array.from({ length: 1000 }, (_, i) => fs.mkdir(path.join(dir, `${i}`.padEnd(250, 'd')))));
    const zip = zipFolder(dir, dir);
    let most = 0;
    for await (const chunk of zip) {
      most = Math.max(most, chunk.length + zip.readableLength + (zip.writableLength ?? 0));
    }
    expect(most).to.be.below(192 * 1024);
  });

  it('stores a name the file manager handles as it is, colons included', async () => {
    const names = ['ab:', 'c:x', 'x', '12:30.txt', 'd:/inner', 'sub/g:'];
    await Promise.all(names.map((name) => put(name)));

    const found = await zipped();

    expect(found).to.have.all.keys(...names, 'd:/', 'sub/');
    expect(found['c:x'].text).to.equal('c:x');
  });

  it('leaves out a name the file manager does not handle, at any depth, and everything under it', async () => {
    sinon.stub(log, 'warn');
    await put('kept');
    await put('a\\b');
    await put('e\\..\\..\\f');
    await put('line\nbreak');
    await put('back\\slash/inner');
    await put('sub/h\\i');
    await put('sub/fine');

    const found = await zipped();

    expect(found).to.have.all.keys('kept', 'sub/', 'sub/fine');
  });

  it('holds a file whose name is not UTF-8', async function () {
    const name = Buffer.concat([Buffer.from(`${dir}/a`), Buffer.from([0xff]), Buffer.from('b')]);
    try {
      await fs.writeFile(name, 'odd');
    } catch (error) {
      if (error.code === 'EILSEQ') this.skip(); // a filesystem that takes no such name
      throw error;
    }
    await put('plain');

    const found = await zipped();

    expect(found).to.have.all.keys('a�b', 'plain');
    expect(found['a�b'].text).to.equal('odd');
  });

  describe('while the folder changes', () => {
    // Runs `change` after the entry is looked at, and before it is read.
    const changing = (name, change) => {
      const lstat = fs.lstat.bind(fs);
      sinon.stub(fs, 'lstat').callsFake(async (file) => {
        const stats = await lstat(file);
        // an entry is named through the descriptor of the folder that holds it
        const walked = file.toString();
        if (walked.startsWith('/proc/self/fd/') && path.basename(walked) === name) await change(path.join(dir, name));
        return stats;
      });
    };

    beforeEach(async () => {
      await put('a');
      await put('b/in');
      await put('c');
      await fs.symlink('a', path.join(dir, 'd'));
    });

    it('goes on without an entry that went before it was looked at', async () => {
      const readdir = fs.readdir.bind(fs);
      sinon.stub(fs, 'readdir').callsFake(async (...args) => {
        const entries = await readdir(...args);
        await fs.rm(path.join(dir, 'c'), { force: true });
        return entries;
      });
      expect(await zipped()).to.have.all.keys('a', 'b/', 'b/in', 'd');
    });

    it('goes on without a file that went after it was looked at', async () => {
      changing('a', (file) => fs.rm(file));
      expect(await zipped()).to.have.all.keys('b/', 'b/in', 'c', 'd');
    });

    it('goes on without what a directory held when it went', async () => {
      changing('b', (file) => fs.rm(file, { recursive: true }));
      expect(await zipped()).to.have.all.keys('a', 'b/', 'c', 'd');
    });

    it('goes on without a link that went after it was looked at', async () => {
      changing('d', (file) => fs.rm(file));
      expect(await zipped()).to.have.all.keys('a', 'b/', 'b/in', 'c');
    });

    it('goes on when a file takes the place of a directory, or of a link', async () => {
      changing('b', async (file) => {
        await fs.rm(file, { recursive: true });
        await fs.writeFile(file, 'now a file');
      });
      expect(await zipped()).to.have.all.keys('a', 'b/', 'c', 'd');
      fs.lstat.restore();
      changing('d', async (file) => {
        await fs.rm(file);
        await fs.writeFile(file, 'now a file');
      });
      expect(await zipped()).to.have.all.keys('a', 'b', 'c');
    });

    it('does not follow a link put in a file\'s place', async () => {
      changing('a', async (file) => {
        await fs.rm(file);
        await fs.symlink('/etc/passwd', file);
      });
      expect(await zipped()).to.have.all.keys('b/', 'b/in', 'c', 'd');
    });

    it('does not go through a link put in a folder\'s place', async () => {
      const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'folder-zip-elsewhere-'));
      try {
        await fs.writeFile(path.join(elsewhere, 'in'), 'not the folder\'s');
        changing('b', async (file) => {
          await fs.rm(file, { recursive: true });
          await fs.symlink(elsewhere, file);
        });

        const found = await zipped();

        // b was a folder when it was looked at, and holds nothing by the time it is read
        expect(found).to.have.all.keys('a', 'b/', 'c', 'd');
      } finally {
        await fs.rm(elsewhere, { recursive: true, force: true });
      }
    });

    it('does not wait on a named pipe put in a file\'s place', async () => {
      const handles = openHandles();
      changing('a', async (file) => {
        await fs.rm(file);
        execFileSync('mkfifo', [file]);
      });
      expect(await zipped()).to.have.all.keys('b/', 'b/in', 'c', 'd');
      // the folder, the pipe, b, b/in and c
      expect(handles.map((handle) => handle.fd)).to.deep.equal([-1, -1, -1, -1, -1]);
    });
  });

  describe('a folder that is not where it is said to be', () => {
    it('ends in an error when the folder really is outside what it must be inside', async () => {
      const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'folder-zip-elsewhere-'));
      try {
        await fs.writeFile(path.join(elsewhere, 'secret'), 'not the volume\'s');
        await fs.symlink(elsewhere, path.join(dir, 'out'));

        await expect(buffer(zipFolder(path.join(dir, 'out'), dir))).to.be.rejectedWith('access outside allowed directory denied');
      } finally {
        await fs.rm(elsewhere, { recursive: true, force: true });
      }
    });

    it('zips a folder reached through a link that stays inside', async () => {
      await put('real/in');
      await fs.symlink('real', path.join(dir, 'alias'));

      expect(contentsOf(await buffer(zipFolder(path.join(dir, 'alias'), dir)))).to.have.all.keys('in');
    });
  });

  describe('that does not end whole', () => {
    it('ends in an error when the folder is a file', async () => {
      await put('file');
      await expect(buffer(zipFolder(path.join(dir, 'file'), dir))).to.be.rejectedWith(/ENOTDIR/);
    });

    it('ends in an error when a file cannot be opened', async () => {
      await put('file');
      sinon.stub(fs, 'open').rejects(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
      await expect(buffer(zipFolder(dir, dir))).to.be.rejectedWith(/EACCES/);
    });

    it('ends in an error, and closes the file, when a read fails', async () => {
      await put('file');
      const handles = openHandles();
      const { open } = fs;
      sinon.restore();
      sinon.stub(fs, 'open').callsFake(async (...args) => {
        const handle = await open(...args);
        handle.read = async () => { throw new Error('EIO: i/o error'); };
        return handle;
      });
      await expect(buffer(zipFolder(dir, dir))).to.be.rejectedWith(/EIO/);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(handles.map((handle) => handle.fd)).to.deep.equal([-1, -1]);
    });
  });

  it('closes the folder, each folder under it and each file it has read', async () => {
    const handles = openHandles();
    await Promise.all(['a', 'b', 'sub/c'].map((name) => put(name)));
    await zipped();
    expect(handles.map((handle) => handle.fd)).to.deep.equal([-1, -1, -1, -1, -1]);
  });

  it('closes the file it is reading when it is destroyed, and opens no other', async () => {
    // Too much to wait in the zip's buffers, and nothing that compresses.
    const big = crypto.randomBytes(8 * 1024 * 1024);
    await Promise.all(['a', 'b', 'c'].map((name) => fs.writeFile(path.join(dir, name), big)));
    const handles = openHandles();
    const zip = zipFolder(dir, dir);
    await once(zip, 'readable');
    // the folder, and the one file being read
    expect(handles).to.have.lengthOf(2);
    handles.forEach((handle) => expect(handle.fd).to.be.greaterThan(-1));

    zip.destroy();
    await new Promise((resolve) => { setTimeout(resolve, 50); });

    expect(handles.map((handle) => handle.fd)).to.deep.equal([-1, -1]);
  });
});
