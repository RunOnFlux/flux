const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const chai = require('chai');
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

  describe('readPublished', () => {
    const file = () => path.join(dir, 'fluxd.json');

    it('reads the RPC port and the cookie file fluxd published', async () => {
      await fs.writeFile(file(), '{"address":"212.71.244.159","pid":5400,"rpcport":36124,"dirs":{"rpccookie":"/run/fluxd/rpc.cookie"}}\n');
      expect(await fluxdCredentials.readPublished(file())).to.eql({ rpcport: 36124, rpccookie: '/run/fluxd/rpc.cookie' });
    });

    it('is null while fluxd has published nothing', async () => {
      expect(await fluxdCredentials.readPublished(file())).to.equal(null);
    });

    it('names no port and no cookie for a fluxd that publishes neither', async () => {
      await fs.writeFile(file(), '{"address":"","pid":5400}\n');
      expect(await fluxdCredentials.readPublished(file())).to.eql({ rpcport: null, rpccookie: null });
    });

    it('names no cookie for one that is not a path', async () => {
      await fs.writeFile(file(), '{"rpcport":36124,"dirs":{"rpccookie":7}}');
      expect(await fluxdCredentials.readPublished(file())).to.eql({ rpcport: 36124, rpccookie: null });
    });

    [['"36124"', 'a string'], ['0', 'zero'], ['65536', 'past 65535'], ['1.5', 'a fraction']].forEach(([value, what]) => {
      it(`refuses a port that is ${what}`, async () => {
        await fs.writeFile(file(), `{"address":"","pid":1,"rpcport":${value}}`);
        await expect(fluxdCredentials.readPublished(file())).to.be.rejectedWith('names no usable rpcport');
      });
    });

    it('refuses a file that is not JSON', async () => {
      await fs.writeFile(file(), '{not json');
      await expect(fluxdCredentials.readPublished(file())).to.be.rejectedWith('is not JSON');
    });
  });

  describe('readFluxdDirs', () => {
    const file = () => path.join(dir, 'fluxd.json');
    const sorted = {
      layout: 'sorted',
      data: '/dat/var/lib/fluxd/labnet',
      chain: '/dat/var/lib/fluxd/chain/labnet',
      debuglog: '/dat/var/lib/fluxd/log/labnet/debug.log',
    };

    it('reads the debug log and the chain directory fluxd published', async () => {
      await fs.writeFile(file(), JSON.stringify({ address: '1.2.3.4', pid: 5, rpcport: 36124, dirs: sorted }));
      expect(await fluxdCredentials.readFluxdDirs(file())).to.eql({
        debuglog: '/dat/var/lib/fluxd/log/labnet/debug.log',
        chain: '/dat/var/lib/fluxd/chain/labnet',
      });
    });

    it('is null while fluxd has published nothing', async () => {
      expect(await fluxdCredentials.readFluxdDirs(file())).to.equal(null);
    });

    it('is null for a fluxd that publishes no directories', async () => {
      await fs.writeFile(file(), JSON.stringify({ address: '1.2.3.4', pid: 5, rpcport: 36124 }));
      expect(await fluxdCredentials.readFluxdDirs(file())).to.equal(null);
    });

    [
      ['null', null],
      ['without a chain', { debuglog: sorted.debuglog }],
      ['without a debug log', { chain: sorted.chain }],
      ['a relative chain', { ...sorted, chain: 'chain' }],
      ['a debug log that is no string', { ...sorted, debuglog: 7 }],
    ].forEach(([what, dirs]) => {
      it(`refuses directories that are ${what}`, async () => {
        await fs.writeFile(file(), JSON.stringify({ rpcport: 36124, dirs }));
        await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith('names no usable dirs');
      });
    });

    it('refuses a file that is not JSON', async () => {
      await fs.writeFile(file(), '{"dirs":');
      await expect(fluxdCredentials.readFluxdDirs(file())).to.be.rejectedWith('is not JSON');
    });
  });
});
