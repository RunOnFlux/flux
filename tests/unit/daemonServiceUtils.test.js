const os = require('node:os');
const fs = require('node:fs/promises');
const chai = require('chai');
const chaiAsPromised = require('chai-as-promised').default;
const sinon = require('sinon');

const { FluxTTLCache, default: cacheManager } = require('../../ZelBack/src/services/utils/cacheManager');
const cacheGroups = require('../../ZelBack/src/services/utils/cacheGroups');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');

const proxyquire = require('proxyquire').noCallThru();

const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');

chai.use(chaiAsPromised);
const { expect } = chai;

describe('daemonServiceUtils tests', () => {
  after(() => {
    cacheManager.resetCaches();
  });

  describe('reading flux.conf', () => {
    // A config whose parse can be held open, so the window between "being read" and "read"
    // is observable rather than a race.
    const heldConfig = () => {
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      class DaemonConfig {
        constructor() { this.configElements = {}; }

        async parseConfig() {
          await held;
          this.configElements = { zelnodeprivkey: 'akey' };
          return true;
        }

        get(name) { return this.configElements[name]; }
      }
      const module = proxyquire('../../ZelBack/src/services/daemonService/daemonServiceUtils', {
        '../utils/daemonConfig': { DaemonConfig },
      });
      return { module, release };
    };

    it('does not tell a caller arriving mid-parse that the config is ready', async () => {
      // Publishing the config before parsing it left a window where it was set and empty.
      // A caller in that window is not told "not yet" - it is told the file is read, and
      // goes on to find nothing in it. That is exactly when callers arrive, since
      // everything wants its key at boot.
      //
      // Asserting the value here would prove nothing: an unpublished config and a published
      // empty one both answer undefined. What separates them is what the second caller is
      // told, which is the thing that decides whether it waits.
      const { module, release } = heldConfig();

      const first = module.ensureConfigLoaded();
      await new Promise((resolve) => { setImmediate(resolve); });

      let secondDone = false;
      const second = module.ensureConfigLoaded().then(() => { secondDone = true; });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(secondDone, 'it was told the config was ready while it was still being read')
        .to.equal(false);

      release();
      await Promise.all([first, second]);
      expect(module.getConfigValue('zelnodeprivkey')).to.equal('akey');
    });

    it('answers from the parsed config once it has one', async () => {
      const { module, release } = heldConfig();
      release();
      await module.ensureConfigLoaded();
      await module.ensureConfigLoaded();
      expect(module.getConfigValue('zelnodeprivkey')).to.equal('akey');
    });
  });

  describe('where fluxd is reached from', () => {
    // `publishes`: a fluxd that publishes its RPC port and where its cookie is, on a
    // node with no flux.conf unless `conf` gives one. Otherwise a fluxd that
    // publishes nothing beside a flux.conf, `conf` or one with an rpcpassword.
    const node = ({
      publishes = false, cookies = [], conf = null, rpcPorts = [36124],
    } = {}) => {
      const state = {
        cookieReads: 0, cookiePaths: [], clients: [], batches: [], parsed: 0, resolved: 0, delays: 0, portReads: 0,
        // What getfluxnodestatus answers; each ask is counted apart from the batches.
        status: { status: 'CONFIRMED', collateral: `COutPoint(${'ab'.repeat(32)}, 1)` },
        statusAsks: 0,
      };
      const ownCollateral = proxyquire('../../ZelBack/src/services/utils/ownCollateral', {
        '../../lib/log': { info: () => {}, error: () => {} },
        './fluxEventBus': { publish: () => {} },
      });
      class DaemonConfig {
        constructor() { this.configElements = {}; }

        get dataDir() { return '/home/node/.flux'; }

        get pathResolved() { return !publishes || conf !== null; }

        async parseConfig() {
          state.parsed += 1;
          if (!this.pathResolved) return false;
          this.configElements = conf ?? {
            zelnodeprivkey: 'filekey', insightexplorer: '1', rpcuser: 'u', rpcpassword: 'p',
          };
          return true;
        }

        async resolvePaths() { state.resolved += 1; }

        get rpcuser() { return this.configElements.rpcuser; }

        get rpcpassword() { return this.configElements.rpcpassword; }

        get rpcport() { return this.configElements.rpcport || null; }

        get(name) { return this.configElements[name]; }

        async write() { state.written = true; }
      }
      class FluxRpc {
        constructor(uri, options) {
          this.url = uri;
          this.auth = options.auth;
          this.socketPath = options.socketPath || null;
          state.clients.push(this);
        }

        async run(method) {
          if (state.runGate && method === 'getbestblockhash') await state.runGate;
          if (state.refuse && state.refuse(this)) {
            const error = new Error('Request failed with status code 401');
            error.status = 401;
            throw error;
          }
          if (state.fail) throw state.fail;
          return `${method}-result`;
        }

        async runBatch(calls) {
          if (calls.length === 1 && calls[0].method === 'getfluxnodestatus') {
            state.statusAsks += 1;
            return state.status instanceof Error
              ? [{ id: 0, result: null, error: { code: -1, message: state.status.message } }]
              : [{ id: 0, result: state.status, error: null }];
          }
          state.batches.push(calls.map((c) => c.method));
          if (state.batchGate) await state.batchGate;
          if (state.refuse && state.refuse(this)) {
            const error = new Error('Request failed with status code 401');
            error.status = 401;
            throw error;
          }
          if (state.batchFails) {
            state.batchFails -= 1;
            throw new Error('batch refused');
          }
          return calls.map(({ method }, id) => {
            if (state.methodFails?.[method]) {
              state.methodFails[method] -= 1;
              return { id, result: null, error: { code: -1, message: 'refused' } };
            }
            if (state.unreported?.includes(method)) {
              return { id, result: null, error: { code: -32601, message: 'Method not found' } };
            }
            const results = {
              getblockcount: 1234,
              getindexinfo: state.indexes ?? { txindex: {}, addressindex: {} },
              getzmqnotifications: [{ type: 'pubhashblock', address: 'tcp://127.0.0.1:16123' }],
            };
            const result = results[method];
            return { id, result, error: null };
          });
        }
      }
      const daemonNodeKey = proxyquire('../../ZelBack/src/services/daemonService/daemonNodeKey', {
        '../../lib/log': { info: () => {}, warn: () => {}, error: () => {} },
      });
      const module = proxyquire('../../ZelBack/src/services/daemonService/daemonServiceUtils', {
        '../utils/daemonConfig': { DaemonConfig },
        '../utils/fluxRpc': { FluxRpc },
        '../utils/ownCollateral': ownCollateral,
        './daemonNodeKey': daemonNodeKey,
        // The wait's poll delay is one turn of the event loop.
        '../serviceHelper': {
          ...serviceHelper,
          delay: () => {
            state.delays += 1;
            return new Promise((resolve) => { setImmediate(resolve); });
          },
        },
        './fluxdCredentials': {
          FLUXD_FILE: '/run/fluxd/fluxd.json',
          readRpcCookie: async (file) => {
            state.cookiePaths.push(file);
            state.cookieReads += 1;
            return cookies[Math.min(state.cookieReads, cookies.length) - 1] ?? null;
          },
          // Each read takes the next published port; the last one stands. A fluxd
          // that publishes no port has published nothing: it is not running.
          readPublished: async () => {
            state.portReads += 1;
            if (!publishes) return null;
            const rpcport = rpcPorts[Math.min(state.portReads, rpcPorts.length) - 1] ?? null;
            return rpcport === null ? null : { rpcport, rpccookie: '/run/fluxd/rpc.cookie', rpcsockets: state.sockets ?? null };
          },
          // The socket fluxd serves to FluxOS, where this process may open it.
          fluxosSocket: async (published) => (published?.rpcsockets && state.opens ? `${published.rpcsockets}/node.sock` : null),
        },
      });
      return {
        module, state, ownCollateral, daemonNodeKey,
      };
    };
    const cookieA = { username: '__cookie__', password: 'a' };
    const cookieB = { username: '__cookie__', password: 'b' };

    // fluxd names the node before its chain has loaded, while the calls the wait
    // ends on are still refused.
    it('takes the node\'s collateral from fluxd\'s status while fluxd still refuses the rest', async () => {
      const { module, state, ownCollateral } = node();
      state.methodFails = { getblockcount: 2 };
      await module.waitForFluxd();
      expect(ownCollateral.get()).to.equal(`${'ab'.repeat(32)}:1`);
      expect(state.statusAsks, 'asked until fluxd named it, and not again').to.equal(1);
      expect(state.batches).to.have.length(3);
    });

    it('takes the node key from the status that names the node', async () => {
      const { module, state, daemonNodeKey } = node();
      state.status = {
        status: 'WaitingForChain', collateral: `COutPoint(${'ab'.repeat(32)}, 1)`, identity_state: 'WaitingForChain', node_pubkey: '02aa',
      };
      state.methodFails = { getblockcount: 1 };
      await module.waitForFluxd();
      expect(daemonNodeKey.get()).to.eql({ heldByFluxd: true, pubKey: '02aa' });
    });

    it('asks fluxd\'s status again at each turn of the wait until fluxd names the node', async () => {
      const { module, state, ownCollateral } = node();
      state.status = new Error('This is not a Flux Node');
      state.methodFails = { getblockcount: 2 };
      await module.waitForFluxd();
      expect(ownCollateral.get()).to.equal(null);
      expect(state.statusAsks).to.equal(3);
    });

    it('reads flux.conf beside a fluxd that publishes nothing and reports nothing', async () => {
      const { module, state } = node();
      state.unreported = ['getindexinfo', 'getzmqnotifications'];
      expect(module.insightIndexes()).to.equal(null);
      await module.buildFluxdClient();
      expect(state.parsed).to.equal(1);
      expect(module.getConfigValue('zelnodeprivkey')).to.equal('filekey');
      expect(state.clients[0].auth).to.eql({ username: 'u', password: 'p' });
      expect(module.insightIndexes()).to.equal(true);
      expect(await module.waitForFluxd(), 'a fluxd with no such commands ends the wait').to.equal(1234);
      expect(state.batches).to.eql([['getblockcount', 'getindexinfo', 'getzmqnotifications']]);
      expect(module.insightIndexes(), 'flux.conf still answers').to.equal(true);
      expect(module.getConfigValue('zmqpubhashblock')).to.equal(undefined);
    });

    it('takes what fluxd reports over flux.conf', async () => {
      const { module, state } = node({
        conf: {
          rpcuser: 'u', rpcpassword: 'p', insightexplorer: '1', zmqpubhashblock: 'tcp://127.0.0.1:1',
        },
      });
      state.indexes = { txindex: {} };
      await module.waitForFluxd();
      expect(module.insightIndexes()).to.equal(false);
      expect(module.getConfigValue('zmqpubhashblock')).to.equal('tcp://127.0.0.1:16123');
      expect(module.getConfigValue('rpcuser')).to.equal('u');
    });

    it('with no flux.conf, reaches fluxd through what fluxd publishes', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA], rpcPorts: [36124] });
      await module.buildFluxdClient();
      expect(state.clients[0].url).to.equal('http://127.0.0.1:36124');
      expect(state.cookiePaths).to.eql(['/run/fluxd/rpc.cookie']);
      expect(state.clients[0].auth).to.eql(cookieA);
      expect(module.getConfigValue('zelnodeprivkey')).to.equal(undefined);
    });

    it('reaches fluxd on the port and cookie fluxd publishes over flux.conf\'s', async () => {
      const { module, state } = node({
        publishes: true, cookies: [cookieA], rpcPorts: [36200], conf: { rpcport: 36124, rpccookiefile: '/elsewhere/cookie' },
      });
      await module.buildFluxdClient();
      expect(state.clients[0].url).to.equal('http://127.0.0.1:36200');
      expect(state.cookiePaths).to.eql(['/run/fluxd/rpc.cookie']);
    });

    it('reaches fluxd on flux.conf\'s port where fluxd publishes none', async () => {
      const { module, state } = node({ conf: { zelnodeprivkey: 'k', rpcuser: 'u', rpcpassword: 'p', rpcport: 36124 } });
      await module.buildFluxdClient();
      expect(state.clients[0].url).to.equal('http://127.0.0.1:36124');
    });

    describe('beside a fluxd that serves FluxOS a socket', () => {
      const served = (options = {}) => {
        const made = node({ publishes: true, cookies: [cookieA], ...options });
        made.state.sockets = '/run/fluxd';
        made.state.opens = true;
        return made;
      };

      it('calls over the socket, with no login', async () => {
        const { module, state } = served();
        await module.buildFluxdClient();
        expect(state.clients[0].socketPath).to.equal('/run/fluxd/node.sock');
        expect(state.clients[0].auth).to.equal(undefined);
        expect(state.cookieReads).to.equal(0);
        expect(module.socketsShut()).to.equal(null);
      });

      it('calls over TCP, with its login, where the socket is not FluxOS\'s to open', async () => {
        const { module, state } = served();
        state.opens = false;
        await module.buildFluxdClient();
        expect(state.clients[0].socketPath).to.equal(null);
        expect(state.clients[0].url).to.equal('http://127.0.0.1:36124');
        expect(state.clients[0].auth).to.eql(cookieA);
        expect(module.socketsShut()).to.equal('/run/fluxd');
      });

      it('goes to the socket once fluxd serves it, when followFluxd is asked', async () => {
        const { module, state } = served();
        state.sockets = null;
        await module.buildFluxdClient();
        await module.followFluxd();
        expect(state.clients, 'nothing changed: the client stands').to.have.length(1);

        state.sockets = '/run/fluxd';
        await module.followFluxd();
        expect(state.clients).to.have.length(2);
        expect(module.getFluxdClient().socketPath).to.equal('/run/fluxd/node.sock');

        await module.followFluxd();
        expect(state.clients).to.have.length(2);
      });

      for (const code of ['ECONNREFUSED', 'ENOENT', 'EACCES']) {
        it(`after a call that reached nothing (${code}), calls where fluxd publishes itself now`, async () => {
          const { module, state } = served();
          await module.buildFluxdClient();
          state.fail = Object.assign(new Error('connect failed'), { code });
          state.sockets = null;

          const answer = await module.executeCall('getblockcount', [], { useCache: false });
          expect(answer.status).to.equal('error');
          expect(state.clients).to.have.length(2);
          expect(module.getFluxdClient().socketPath).to.equal(null);

          state.fail = null;
          expect((await module.executeCall('getblockcount', [], { useCache: false })).status).to.equal('success');
        });
      }

      it('does not log in again on the socket', async () => {
        const { module, state } = served();
        await module.buildFluxdClient();
        state.refuse = () => true;
        const answer = await module.executeCall('getblockcount', [], { useCache: false });
        expect(answer.status).to.equal('error');
        expect(state.clients).to.have.length(1);
      });
    });

    it('waits while fluxd publishes no RPC port, and reaches it on the one it publishes', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA], rpcPorts: [null, null, 36124] });
      expect(await module.waitForFluxd()).to.equal(1234);
      expect(state.portReads).to.equal(3);
      expect(state.delays).to.equal(2);
      expect(state.clients.map((client) => client.url)).to.eql(['http://127.0.0.1:36124']);
    });

    it('answers a call made while fluxd publishes no RPC port with an error', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA], rpcPorts: [null] });
      const answer = await module.executeCall('getblockcount', [], { useCache: false });
      expect(answer.status).to.equal('error');
      expect(answer.data.code).to.equal(module.FLUXD_RPC_PORT_UNPUBLISHED);
      const batch = await module.executeBatchCall([{ method: 'getblockcount' }]);
      expect(batch.status).to.equal('error');
      expect(state.clients).to.eql([]);
    });

    it('logs in once for the calls fluxd refuses together after it restarts', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA, cookieB] });
      await module.waitForFluxd();
      // The wait the restart starts is held at its batch, so it is still the one in flight below.
      let release;
      state.batchGate = new Promise((resolve) => { release = resolve; });
      state.refuse = (client) => client.auth?.password === 'a';
      const answers = await Promise.all([1, 2, 3].map(() => module.executeCall('getblockcount', [], { useCache: false })));
      expect(answers.map((answer) => answer.status)).to.eql(['success', 'success', 'success']);
      expect(state.cookieReads, 'one login for the three refusals').to.equal(2);
      expect(state.batches, 'fluxd asked about itself once more').to.have.length(2);
      release();
      await module.waitForFluxd();
      expect(state.batches).to.have.length(2);
    });

    describe('an answer kept from the chain\'s tip', () => {
      it('is given again until the tip moves, and asked of fluxd again after', async () => {
        const { module, state } = node({ publishes: true, cookies: [cookieA] });
        await module.waitForFluxd();
        module.chainTipMoved();
        let asked = 0;
        state.refuse = () => { asked += 1; return false; };

        await module.executeCall('getmempoolinfo');
        await module.executeCall('getmempoolinfo');
        expect(asked).to.equal(1);

        module.chainTipMoved();
        await module.executeCall('getmempoolinfo');
        expect(asked).to.equal(2);
      });

      it('is not kept when the tip moved while fluxd was answering', async () => {
        const { module, state } = node({ publishes: true, cookies: [cookieA] });
        await module.waitForFluxd();
        module.chainTipMoved();
        let release;
        state.runGate = new Promise((resolve) => { release = resolve; });
        const answer = module.executeCall('getbestblockhash');
        await new Promise((resolve) => { setImmediate(resolve); });
        module.chainTipMoved();
        release();
        expect((await answer).status).to.equal('success');
        expect(module.getStandardCache('getbestblockhash')).to.equal(undefined);
      });

      it('leaves the routes that give it as well', () => {
        const { module } = node();
        const changed = sinon.spy(cacheGroups, 'changed');
        module.chainTipMoved();
        sinon.assert.calledOnceWithExactly(changed, module.CHAIN_TIP_CACHE_GROUP);
        changed.restore();
      });
    });

    it('does not log in again for a call refused after another call already has', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA, cookieB] });
      await module.waitForFluxd();
      // A call in flight on the old login when fluxd restarts, and the wait the
      // restart starts, both held.
      let releaseCall;
      let releaseWait;
      state.runGate = new Promise((resolve) => { releaseCall = resolve; });
      state.batchGate = new Promise((resolve) => { releaseWait = resolve; });
      const held = module.executeCall('getbestblockhash', [], { useCache: false });
      state.refuse = (client) => client.auth?.password === 'a';
      expect((await module.executeCall('getblockcount', [], { useCache: false })).status).to.equal('success');
      expect(state.cookieReads).to.equal(2);

      releaseCall();
      expect((await held).status, 'the held call is made again on the new login').to.equal('success');
      expect(state.cookieReads, 'the held call does not log in again').to.equal(2);
      expect(state.batches).to.have.length(2);
      releaseWait();
      await module.waitForFluxd();
      expect(state.batches).to.have.length(2);
    });

    it('reads the RPC port again with the cookie when fluxd restarts', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA, cookieB], rpcPorts: [36124, 36200] });
      await module.waitForFluxd();
      state.refuse = (client) => client.auth?.password === 'a';
      const answer = await module.executeCall('getblockcount', [], { useCache: false });
      expect(answer.status).to.equal('success');
      expect(state.clients.at(-1).url).to.equal('http://127.0.0.1:36200');
      await module.waitForFluxd();
    });

    it('waits for fluxd\'s indexes and ZMQ notifications along with its first answer', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA] });
      await module.buildFluxdClient();
      expect(module.insightIndexes()).to.equal(null);

      expect(await module.waitForFluxd()).to.equal(1234);
      expect(state.batches).to.eql([['getblockcount', 'getindexinfo', 'getzmqnotifications']]);
      expect(module.insightIndexes()).to.equal(true);
      expect(module.getConfigValue('zmqpubhashblock')).to.equal('tcp://127.0.0.1:16123');
      expect(module.getConfigValue('zmqpubrawtx')).to.equal(undefined);

      await module.executeCall('getblockcount', [], { useCache: false });
      expect(state.batches, 'a call does not ask fluxd about itself').to.have.length(1);
    });

    it('answers no index when fluxd keeps none', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA] });
      state.indexes = { txindex: {} };
      await module.waitForFluxd();
      expect(module.insightIndexes()).to.equal(false);
    });

    it('reads the cookie again on a 401, and asks fluxd about itself again, keeping the last answer meanwhile', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA, cookieB] });
      await module.waitForFluxd();
      expect(module.insightIndexes()).to.equal(true);

      // fluxd restarted, without the indexes: the old cookie is refused.
      let release;
      state.batchGate = new Promise((resolve) => { release = resolve; });
      state.indexes = { txindex: {} };
      state.refuse = (client) => client.auth?.password === 'a';
      const answer = await module.executeCall('getblockcount', [], { useCache: false });
      expect(answer.status).to.equal('success');
      expect(state.cookieReads).to.equal(2);
      expect(state.clients.at(-1).auth).to.eql(cookieB);
      expect(state.batches, 'fluxd is asked about itself again').to.have.length(2);
      expect(module.insightIndexes(), 'the last answer stands until fluxd gives a new one').to.equal(true);

      release();
      await module.waitForFluxd();
      expect(module.insightIndexes()).to.equal(false);
    });

    it('reads the cookie once per refusal, and reports a second refusal', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA] });
      await module.buildFluxdClient();
      // The refusal starts a wait for fluxd; held, so the cookie reads counted are the call's.
      let release;
      state.batchGate = new Promise((resolve) => { release = resolve; });
      state.refuse = () => true;
      const answer = await module.executeCall('getblockcount', [], { useCache: false });
      expect(answer.status).to.equal('error');
      expect(state.cookieReads).to.equal(2);
      expect(state.batches, 'the refusal started a wait for fluxd').to.have.length(1);

      state.refuse = null;
      release();
      expect(await module.waitForFluxd()).to.equal(1234);
    });

    it('does not read the cookie again for an error that is not a refused login', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA] });
      await module.buildFluxdClient();
      state.fail = Object.assign(new Error('Loading block index...'), { code: -28 });
      const answer = await module.executeCall('getblockcount', [], { useCache: false });
      expect(answer.status).to.equal('error');
      expect(state.cookieReads).to.equal(1);
    });

    describe('a flux.conf that sets no rpcpassword', () => {
      // fluxd then authenticates only with its cookie.
      [
        [{ rpccookiefile: '/run/fluxd/rpc.cookie' }, '/run/fluxd/rpc.cookie'],
        [{ rpccookiefile: 'rpc.cookie' }, '/home/node/.flux/rpc.cookie'],
        [{}, '/home/node/.flux/.cookie'],
      ].forEach(([extra, expected]) => {
        it(`logs in with the cookie at ${expected}`, async () => {
          const { module, state } = node({ cookies: [cookieA], conf: { zelnodeprivkey: 'filekey', ...extra } });
          await module.buildFluxdClient();
          expect(state.cookiePaths).to.eql([expected]);
          expect(state.clients[0].auth).to.eql(cookieA);
        });
      });

      it('reads the cookie again on a 401', async () => {
        const { module, state } = node({ cookies: [cookieA, cookieB], conf: { rpccookiefile: '/run/fluxd/rpc.cookie' } });
        await module.buildFluxdClient();
        state.refuse = (client) => client.auth?.password === 'a';
        const answer = await module.executeCall('getblockcount', [], { useCache: false });
        expect(answer.status).to.equal('success');
        expect(state.clients.at(-1).auth).to.eql(cookieB);
        await module.waitForFluxd();
      });
    });

    it('with no flux.conf and nothing published, answers fluxd being down as an error', async () => {
      const hostPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'linux' });
      sinon.stub(os, 'homedir').returns('/home/node');
      sinon.stub(fs, 'stat').rejects(new Error('ENOENT'));
      const cookiePaths = [];
      class FluxRpc {
        // eslint-disable-next-line class-methods-use-this
        async run() { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); }
      }
      const module = proxyquire('../../ZelBack/src/services/daemonService/daemonServiceUtils', {
        '../utils/fluxRpc': { FluxRpc },
        './fluxdCredentials': {
          FLUXD_FILE: '/run/fluxd/fluxd.json',
          readPublished: async () => null,
          fluxosSocket: async () => null,
          readRpcCookie: async (file) => { cookiePaths.push(file); return null; },
        },
      });

      try {
        const answer = await module.executeCall('getblockcount', [], { useCache: false });
        expect(answer.status).to.equal('error');
        expect(answer.data.code).to.equal(module.FLUXD_RPC_PORT_UNPUBLISHED);
        expect(cookiePaths).to.eql([]);
      } finally {
        Object.defineProperty(process, 'platform', { value: hostPlatform });
        sinon.restore();
      }
    });

    it('a 401 on a node that reads flux.conf is an error, not a cookie to read', async () => {
      const { module, state } = node({ cookies: [cookieA] });
      await module.buildFluxdClient();
      state.refuse = () => true;
      const answer = await module.executeCall('getblockcount', [], { useCache: false });
      expect(answer.status).to.equal('error');
      expect(state.cookieReads).to.equal(0);
    });

    describe('when fluxd does not report its facts', () => {
      it('keeps asking until fluxd answers', async () => {
        const { module, state } = node({ publishes: true, cookies: [cookieA] });
        state.batchFails = 2;
        expect(await module.waitForFluxd()).to.equal(1234);
        expect(state.batches).to.have.length(3);
        expect(state.delays).to.equal(2);
        expect(module.insightIndexes()).to.equal(true);
      });

      ['getindexinfo', 'getzmqnotifications'].forEach((method) => {
        it(`does not end the wait while ${method} fails`, async () => {
          const { module, state } = node({ publishes: true, cookies: [cookieA] });
          state.methodFails = { [method]: 2 };
          await module.waitForFluxd();
          expect(state.batches).to.have.length(3);
          expect(module.insightIndexes()).to.equal(true);
          expect(module.getConfigValue('zmqpubhashblock')).to.equal('tcp://127.0.0.1:16123');
        });
      });

      it('keeps waiting through fluxd\'s warmup', async () => {
        const { module, state } = node({ publishes: true, cookies: [cookieA] });
        state.methodFails = { getblockcount: 3 };
        expect(await module.waitForFluxd()).to.equal(1234);
        expect(state.batches).to.have.length(4);
      });
    });

    it('shares one wait among callers arriving together', async () => {
      const { module, state } = node({ publishes: true, cookies: [cookieA] });
      await Promise.all([1, 2, 3].map(() => module.waitForFluxd()));
      expect(state.batches).to.have.length(1);
    });
  });

  describe('executeCall tests', () => {
    let getSpy;
    beforeEach(() => {
      getSpy = sinon.spy(FluxTTLCache.prototype, 'get');
    });

    afterEach(() => {
      daemonServiceUtils.setFluxdClient(null);
      sinon.restore();
    });

    it('should return getBlock from cache if it exists', async () => {
      const rpc = 'getBlock';
      const params = ['00000000000000000000000000000000000000000000000000000000000abcde', 2];
      const key = rpc + JSON.stringify(params);
      const data = 'testvalue';
      const expectedSuccessMessage = {
        status: 'success',
        data,
      };
      daemonServiceUtils.setBlockCache(key, data);

      const result = await daemonServiceUtils.executeCall(rpc, params);

      expect(result).to.eql(expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(getSpy, key);
    });

    it('should return getRawTransaction from cache if it exists', async () => {
      const rpc = 'getRawTransaction';
      const params = ['testing3', 'testing4'];
      const key = rpc + JSON.stringify(params);
      const data = 'testvalue';
      const expectedSuccessMessage = {
        status: 'success',
        data,
      };
      daemonServiceUtils.setRawTxCache(key, data);

      const result = await daemonServiceUtils.executeCall(rpc, params);

      expect(result).to.eql(expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(getSpy, key);
    });

    it('should return data from cache if it exists', async () => {
      const rpc = 'getInfo';
      const params = ['testing3', 'testing4'];
      const key = rpc + JSON.stringify(params);
      const data = 'testvalue';
      const expectedSuccessMessage = {
        status: 'success',
        data,
      };
      daemonServiceUtils.setStandardCache(key, data);

      const result = await daemonServiceUtils.executeCall(rpc, params);

      expect(result).to.eql(expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(getSpy, key);
    });

    it('should call rpc client if getBlock data is not cached ', async () => {
      const rpc = 'getBlock';
      const params = ['00000000000000000000000000000000000000000000000000000000000abcde'];
      const key = rpc + JSON.stringify(params);
      const data = 'testvalue';
      const expectedSuccessMessage = {
        status: 'success',
        data,
      };
      const daemonRpcClientStub = sinon.stub().resolves(data);

      daemonServiceUtils.setFluxdClient({ run: daemonRpcClientStub });
      const result = await daemonServiceUtils.executeCall(rpc, params);

      expect(result).to.eql(expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(getSpy, key);
      sinon.assert.calledOnceWithExactly(daemonRpcClientStub, rpc, { params });
      expect(daemonServiceUtils.getBlockCache(key)).to.eql(data);
    });

    it('asks fluxd for a block asked for by height every time, and keeps no copy', async () => {
      const rpc = 'getBlock';
      const params = ['2952005', 2];
      const key = rpc + JSON.stringify(params);
      daemonServiceUtils.setBlockCache(key, 'a block a reorganisation replaced');
      const daemonRpcClientStub = sinon.stub().resolves('the active block');
      daemonServiceUtils.setFluxdClient({ run: daemonRpcClientStub });

      const first = await daemonServiceUtils.executeCall(rpc, params);
      const second = await daemonServiceUtils.executeCall(rpc, params);

      expect(first.data).to.equal('the active block');
      expect(second.data).to.equal('the active block');
      sinon.assert.calledTwice(daemonRpcClientStub);
    });

    it('asks fluxd for the hash at a height every time, and keeps no copy', async () => {
      const rpc = 'getBlockHash';
      const params = [2952005];
      const key = rpc + JSON.stringify(params);
      daemonServiceUtils.setStandardCache(key, 'the hash a reorganisation replaced');
      const daemonRpcClientStub = sinon.stub().resolves('the active hash');
      daemonServiceUtils.setFluxdClient({ run: daemonRpcClientStub });

      const first = await daemonServiceUtils.executeCall(rpc, params);
      const second = await daemonServiceUtils.executeCall(rpc, params);

      expect(first.data).to.equal('the active hash');
      expect(second.data).to.equal('the active hash');
      sinon.assert.calledTwice(daemonRpcClientStub);
    });

    it('should call rpc client if getRawTransaction data is not cached ', async () => {
      const rpc = 'getRawTransaction';
      const params = ['getRawTransactionParam'];
      const key = rpc + JSON.stringify(params);
      const data = 'testvalue';
      const expectedSuccessMessage = {
        status: 'success',
        data,
      };
      const daemonRpcClientStub = sinon.stub().resolves(data);
      daemonServiceUtils.setFluxdClient({ run: daemonRpcClientStub });

      const result = await daemonServiceUtils.executeCall(rpc, params);

      expect(result).to.eql(expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(getSpy, key);
      sinon.assert.calledOnceWithExactly(daemonRpcClientStub, rpc, { params });
      expect(daemonServiceUtils.getRawTxCacheCache(key)).to.eql(data);
    });

    it('should call rpc client if any other rpc call data is not cached ', async () => {
      const rpc = 'getInfo';
      const params = ['testingcallParam'];
      const key = rpc + JSON.stringify(params);
      const data = 'testvalue';
      const expectedSuccessMessage = {
        status: 'success',
        data,
      };
      const daemonRpcClientStub = sinon.stub().resolves(data);
      daemonServiceUtils.setFluxdClient({ run: daemonRpcClientStub });

      const result = await daemonServiceUtils.executeCall(rpc, params);

      expect(result).to.eql(expectedSuccessMessage);
      sinon.assert.calledOnceWithExactly(getSpy, key);
      sinon.assert.calledOnceWithExactly(daemonRpcClientStub, rpc, { params });
      expect(daemonServiceUtils.getStandardCache(key)).to.eql(data);
    });

    it('should return an error message if rpc call throws an error', async () => {
      const rpc = 'getInfo';
      const params = ['someParameterGetinfo'];
      const expectedErrorMessage = {
        status: 'error',
        data: {
          code: undefined,
          message: 'Error',
          name: 'Error',
        },
      };
      const daemonRpcClientStub = sinon.stub().throws();
      daemonServiceUtils.setFluxdClient({ run: daemonRpcClientStub });

      const result = await daemonServiceUtils.executeCall(rpc, params);

      expect(result).to.eql(expectedErrorMessage);
    });
  });

  describe('executeBatchCall tests', () => {
    afterEach(() => {
      daemonServiceUtils.setFluxdClient(null);
      sinon.restore();
    });

    it('should delegate to fluxdClient.runBatch', async () => {
      const batchData = [{ id: 0, result: 'ok', error: null }];
      const runBatchStub = sinon.stub().resolves(batchData);
      daemonServiceUtils.setFluxdClient({ run: sinon.stub(), runBatch: runBatchStub });

      const calls = [{ method: 'getblockcount', params: [] }];
      const result = await daemonServiceUtils.executeBatchCall(calls);

      expect(result.status).to.equal('success');
      expect(result.data).to.eql(batchData);
      sinon.assert.calledOnceWithExactly(runBatchStub, calls);
    });

    it('should return error message on failure', async () => {
      const runBatchStub = sinon.stub().rejects(new Error('Connection refused'));
      daemonServiceUtils.setFluxdClient({ run: sinon.stub(), runBatch: runBatchStub });

      const calls = [{ method: 'getblockcount', params: [] }];
      const result = await daemonServiceUtils.executeBatchCall(calls);

      expect(result.status).to.equal('error');
      expect(result.data.message).to.equal('Connection refused');
    });

    it('should not use cache or lock', async () => {
      const getSpy = sinon.spy(FluxTTLCache.prototype, 'get');
      const batchData = [{ id: 0, result: 'ok', error: null }];
      const runBatchStub = sinon.stub().resolves(batchData);
      daemonServiceUtils.setFluxdClient({ run: sinon.stub(), runBatch: runBatchStub });

      await daemonServiceUtils.executeBatchCall([{ method: 'getblockcount', params: [] }]);

      sinon.assert.notCalled(getSpy);
    });
  });

  describe('fluxdDataDir', () => {
    const saved = process.env.FLUXD_PATH;

    afterEach(() => {
      if (saved === undefined) delete process.env.FLUXD_PATH;
      else process.env.FLUXD_PATH = saved;
      sinon.restore();
    });

    it('is FLUXD_PATH when the image sets it', () => {
      process.env.FLUXD_PATH = '/dat/var/lib/fluxd';
      sinon.stub(os, 'homedir').returns('/home/node');
      expect(daemonServiceUtils.fluxdDataDir()).to.equal('/dat/var/lib/fluxd');
    });

    it('is ~/.flux without FLUXD_PATH', () => {
      delete process.env.FLUXD_PATH;
      sinon.stub(os, 'homedir').returns('/home/node');
      expect(daemonServiceUtils.fluxdDataDir()).to.equal('/home/node/.flux');
    });
  });
});
