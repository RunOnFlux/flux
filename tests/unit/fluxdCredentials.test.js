const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const chai = require('chai');
const sinon = require('sinon');
const chaiAsPromised = require('chai-as-promised');

const fluxdCredentials = require('../../ZelBack/src/services/daemonService/fluxdCredentials');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('fluxdCredentials tests', () => {
  let dir;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fluxd-credentials-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  describe('readNodeKeyCredential', () => {
    it('reads the node-key credential, trimmed', async () => {
      await fs.writeFile(path.join(dir, 'node-key'), 'L1aW4aubDFB7yfras2S1mN3bqg9nwySY8nkoLmJebSLD5BWv3ENZ\n');
      const key = await fluxdCredentials.readNodeKeyCredential({ CREDENTIALS_DIRECTORY: dir });
      expect(key).to.equal('L1aW4aubDFB7yfras2S1mN3bqg9nwySY8nkoLmJebSLD5BWv3ENZ');
    });

    it('is null when the unit passes no credentials', async () => {
      expect(await fluxdCredentials.readNodeKeyCredential({})).to.equal(null);
    });

    it('is null when the credentials passed do not include the node key', async () => {
      await fs.writeFile(path.join(dir, 'other'), 'x');
      expect(await fluxdCredentials.readNodeKeyCredential({ CREDENTIALS_DIRECTORY: dir })).to.equal(null);
    });

    it('refuses an empty node key, naming the file', async () => {
      await fs.writeFile(path.join(dir, 'node-key'), '\n');
      await expect(fluxdCredentials.readNodeKeyCredential({ CREDENTIALS_DIRECTORY: dir }))
        .to.be.rejectedWith(`the node-key credential ${path.join(dir, 'node-key')} is empty`);
    });

    it('refuses a node key it cannot read, naming the file', async function unreadable() {
      if (process.getuid && process.getuid() === 0) this.skip(); // root reads a mode-000 file
      const file = path.join(dir, 'node-key');
      await fs.writeFile(file, 'akey');
      await fs.chmod(file, 0o000);
      await expect(fluxdCredentials.readNodeKeyCredential({ CREDENTIALS_DIRECTORY: dir }))
        .to.be.rejectedWith(`the node-key credential ${file} cannot be read`);
    });
  });

  describe('loadNodeKey', () => {
    // A copy of the module of its own: the loaded key is the process's, and every
    // other suite runs with none.
    const modulePath = require.resolve('../../ZelBack/src/services/daemonService/fluxdCredentials');
    let shared;
    let isolated;
    beforeEach(() => {
      shared = require.cache[modulePath];
      delete require.cache[modulePath];
      // eslint-disable-next-line global-require
      isolated = require('../../ZelBack/src/services/daemonService/fluxdCredentials');
    });
    afterEach(() => {
      require.cache[modulePath] = shared;
    });

    it('reads the credential once per process', async () => {
      await fs.writeFile(path.join(dir, 'node-key'), 'firstkey');
      const loaded = await isolated.loadNodeKey({ CREDENTIALS_DIRECTORY: dir });
      await fs.writeFile(path.join(dir, 'node-key'), 'secondkey');
      expect(loaded).to.equal('firstkey');
      expect(await isolated.loadNodeKey({})).to.equal('firstkey');
    });
  });

  describe('parseCookie', () => {
    it('splits at the first colon', () => {
      expect(fluxdCredentials.parseCookie('__cookie__:ab:c/d+=\n'))
        .to.eql({ username: '__cookie__', password: 'ab:c/d+=' });
    });

    ['', 'nocolon', ':password', 'user:'].forEach((text) => {
      it(`refuses ${JSON.stringify(text)}`, () => {
        expect(fluxdCredentials.parseCookie(text)).to.equal(null);
      });
    });
  });

  describe('readRpcCookie', () => {
    it('reads the cookie fluxd wrote', async () => {
      const file = path.join(dir, 'rpc.cookie');
      await fs.writeFile(file, '__cookie__:c2VjcmV0');
      expect(await fluxdCredentials.readRpcCookie(file))
        .to.eql({ username: '__cookie__', password: 'c2VjcmV0' });
    });

    it('is null while fluxd has written none', async () => {
      expect(await fluxdCredentials.readRpcCookie(path.join(dir, 'rpc.cookie'))).to.equal(null);
    });
  });

  describe('readFluxdRpcPort', () => {
    const file = () => path.join(dir, 'fluxd.json');

    it('reads the RPC port fluxd published', async () => {
      await fs.writeFile(file(), '{"address":"212.71.244.159","pid":5400,"rpcport":36124}\n');
      expect(await fluxdCredentials.readFluxdRpcPort(file())).to.equal(36124);
    });

    it('is null while fluxd has published nothing', async () => {
      expect(await fluxdCredentials.readFluxdRpcPort(file())).to.equal(null);
    });

    it('is null for a fluxd that publishes no port', async () => {
      await fs.writeFile(file(), '{"address":"","pid":5400}\n');
      expect(await fluxdCredentials.readFluxdRpcPort(file())).to.equal(null);
    });

    [['"36124"', 'a string'], ['0', 'zero'], ['65536', 'past 65535'], ['1.5', 'a fraction']].forEach(([value, what]) => {
      it(`refuses a port that is ${what}`, async () => {
        await fs.writeFile(file(), `{"address":"","pid":1,"rpcport":${value}}`);
        await expect(fluxdCredentials.readFluxdRpcPort(file())).to.be.rejectedWith('names no usable rpcport');
      });
    });

    it('refuses a file that is not JSON', async () => {
      await fs.writeFile(file(), '{not json');
      await expect(fluxdCredentials.readFluxdRpcPort(file())).to.be.rejectedWith('is not JSON');
    });

    it('refuses a file it cannot read, naming the file and why', async () => {
      await fs.mkdir(file());
      await expect(fluxdCredentials.readFluxdRpcPort(file())).to.be.rejectedWith(`${file()} cannot be read: EISDIR`);
    });
  });

  describe('readFluxdDirs', () => {
    const file = () => path.join(dir, 'dirs.json');
    // As fluxd writes it: its owner's alone, whatever the umask.
    const write = async (text) => {
      await fs.writeFile(file(), text);
      await fs.chmod(file(), 0o644);
    };
    const sorted = {
      layout: 'sorted',
      data: '/dat/var/lib/fluxd/labnet',
      chain: '/dat/var/lib/fluxd/chain/labnet',
      debuglog: '/dat/var/lib/fluxd/log/labnet/debug.log',
    };

    it('reads the debug log and the chain directory fluxd published, and fluxd as the file\'s owner', async () => {
      await write(JSON.stringify(sorted));
      expect(await fluxdCredentials.readFluxdDirs(file())).to.eql({
        debuglog: '/dat/var/lib/fluxd/log/labnet/debug.log',
        chain: '/dat/var/lib/fluxd/chain/labnet',
        owner: (await fs.stat(file())).uid,
      });
    });

    it('refuses a link in place of the file', async () => {
      const target = path.join(dir, 'elsewhere.json');
      await fs.writeFile(target, JSON.stringify(sorted), { mode: 0o644 });
      await fs.symlink(target, file());
      await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith('is a link');
    });

    it('refuses a file others than its owner can write', async () => {
      await fs.writeFile(file(), JSON.stringify(sorted));
      await fs.chmod(file(), 0o664);
      await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith('can be written by others');
    });

    it('refuses a file root owns', async () => {
      await write(JSON.stringify(sorted));
      const realStat = fs.stat;
      const handleStat = sinon.stub().callsFake(async () => ({ ...(await realStat(file())), uid: 0, isFile: () => true }));
      const realOpen = fs.open;
      sinon.stub(fs, 'open').callsFake(async (...args) => Object.assign(await realOpen(...args), { stat: handleStat }));
      try {
        await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith('is root\'s');
      } finally {
        sinon.restore();
      }
    });

    it('is null while fluxd has published nothing', async () => {
      expect(await fluxdCredentials.readFluxdDirs(file())).to.equal(null);
    });

    [
      ['without a chain', { debuglog: sorted.debuglog }],
      ['without a debug log', { chain: sorted.chain }],
      ['a relative chain', { ...sorted, chain: 'chain' }],
      ['a debug log that is no string', { ...sorted, debuglog: 7 }],
      ['no object', 7],
      ['null', null],
    ].forEach(([what, dirs]) => {
      it(`refuses directories that are ${what}`, async () => {
        await write(JSON.stringify(dirs));
        await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith('names no usable dirs');
      });
    });

    it('refuses a file that is not JSON', async () => {
      await write('{"chain":');
      await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith('is not JSON');
    });

    it('refuses a file it cannot open, naming the file and why', async () => {
      const blocked = path.join(dir, 'plain');
      await fs.writeFile(blocked, '');
      const under = path.join(blocked, 'dirs.json');
      await expect(fluxdCredentials.readFluxdDirs(under)).to.be.rejectedWith(`${under} cannot be read: ENOTDIR`);
    });

    it('refuses a directory in place of the file', async () => {
      await fs.mkdir(file());
      await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith(`${file()} is not a file`);
    });

    it('refuses a FIFO in place of the file without waiting for a writer', async () => {
      await execFile('mkfifo', ['-m', '644', file()]);
      await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith(`${file()} is not a file`);
    });

    it('refuses a file it opens and cannot read, naming the file and why', async () => {
      await write(JSON.stringify(sorted));
      const realOpen = fs.open;
      sinon.stub(fs, 'open').callsFake(async (...args) => Object.assign(await realOpen(...args), {
        readFile: sinon.stub().rejects(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })),
      }));
      try {
        await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith(`${file()} cannot be read: EIO`);
      } finally {
        sinon.restore();
      }
    });
  });
});
