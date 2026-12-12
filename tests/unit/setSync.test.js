const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter, once } = require('events');
const proxyquire = require('proxyquire').noCallThru();
const config = require('config');
const setReconciler = require('../../ZelBack/src/services/appMessaging/setReconciler');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

const MODULE_PATH = '../../ZelBack/src/services/setSync';
const SET = 'testSet';

const member = (id, version) => ({ identity: id, version, message: { data: { id, v: version } } });

function memoryStore(members = []) {
  const held = new Map(members.map((m) => [m.identity, m]));
  return {
    held,
    digests: async () => setReconciler.bucketDigests([...held.values()], { identityOf: (m) => m.identity, versionOf: (m) => m.version }),
    bucket: async (index) => [...held.values()].filter((m) => setReconciler.bucketOf(m.identity) === index).map((m) => m.message),
    versions: async (ids) => new Map(ids.filter((id) => held.has(id)).map((id) => [id, held.get(id).version])),
    apply: async (message, identity, version, merge) => {
      const current = held.get(identity);
      if (current && (merge === 'union' || current.version >= version)) return false;
      held.set(identity, { identity, version, message });
      return true;
    },
  };
}

// Every node is its own copy of setSync, joined to the others through `network`.
function makeNetwork({ batchSize = 2, timeoutMs = 300 } = {}) {
  const nodes = new Map();
  const network = { nodes, dropped: new Set(), sent: [] };

  network.deliver = (fromKey, toKey, message) => {
    network.sent.push({ from: fromKey, to: toKey, type: message.type, message });
    if (network.dropped.has(message.type)) return;
    const to = nodes.get(toKey);
    const asSeen = to?.peers.get(fromKey);
    if (!to || !asSeen) return;
    const handlers = {
      fluxsetchanged: to.sync.handleChanged,
      fluxsetindexrequest: to.sync.handleIndexRequest,
      fluxsetindex: to.sync.handleIndex,
      fluxsetrequest: to.sync.handleRequest,
      fluxsetsync: to.sync.handleSync,
    };
    setImmediate(() => handlers[message.type]({ data: JSON.parse(JSON.stringify(message)) }, asSeen));
  };

  network.add = (key, {
    store = memoryStore(), listed = () => true, verify = async (ms) => ms.map(() => true), merge = 'latestWins',
  } = {}) => {
    const bus = new EventEmitter();
    const peers = new Map();
    const batcher = (peer, send) => {
      let batch = [];
      return {
        async add(event) {
          batch.push(event);
          if (batch.length >= batchSize) { await send(batch, false); batch = []; }
        },
        finish: () => send(batch, true),
      };
    };
    const sync = proxyquire(MODULE_PATH, {
      config: {
        fluxapps: { setSyncAnswerTimeoutMs: timeoutMs, syncAnswerBatchSize: 2000 },
        database: { appsglobal: { database: 'unused' } },
      },
      '../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      './dbHelper': {},
      './fluxCommunicationMessagesSender': {
        sendSignedMessage: async (message, peer) => network.deliver(key, peer.key, message),
        syncAnswerBatches: batcher,
      },
      './networkStateService': { getFluxnodeBySocketAddress: async (k) => (listed(k) ? { ip: k } : null) },
      './utils/fluxEventBus': { publish: (event, payload) => bus.emit(event, payload) },
      './utils/peerState': {
        peerManager: {
          get: (k) => peers.get(k),
          getCapablePeers: (capability) => [...peers.values()].filter((p) => p.remoteCapabilities.has(capability)),
        },
      },
    });
    const verifySpy = sinon.spy(verify);
    sync.declare({
      name: SET,
      capability: SET,
      merge,
      identify: async (message) => message.data.id,
      versionOf: (message) => message.data.v,
      verify: verifySpy,
      store,
    });
    const node = {
      key, sync, store, bus, peers, verify: verifySpy,
    };
    nodes.set(key, node);
    return node;
  };

  // Each side sees the other, claiming `capabilities`, and is told it connected.
  network.connect = (a, b, { capabilities = [SET], connectionId = 1 } = {}) => {
    a.peers.set(b.key, { key: b.key, connectionId, remoteCapabilities: new Set(capabilities) });
    b.peers.set(a.key, { key: a.key, connectionId, remoteCapabilities: new Set(capabilities) });
  };

  return network;
}

const nextRound = (node) => once(node.bus, 'setSync:round').then(([payload]) => payload);

describe('setSync', () => {
  describe('between two nodes', () => {
    it('a converged pair exchanges one question and a match, and pulls nothing', async () => {
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127', { store: memoryStore([member('n1', 1), member('n2', 4)]) });
      const b = net.add('10.0.0.2:16127', { store: memoryStore([member('n1', 1), member('n2', 4)]) });
      net.connect(a, b);

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      expect(await round).to.include({ outcome: 'matched', stored: 0 });
      expect(net.sent.map((s) => s.type)).to.deep.equal(['fluxsetindexrequest', 'fluxsetindex']);
      expect(net.sent[1].message).to.include({ match: true }).and.not.have.property('digests');
    });

    it('pulls only the buckets that differ, until both hold the same set', async () => {
      const shared = Array.from({ length: 40 }, (_, i) => member(`n${i}`, 1));
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127', { store: memoryStore(shared) });
      const b = net.add('10.0.0.2:16127', { store: memoryStore([...shared, member('x1', 1), member('x2', 7)]) });
      net.connect(a, b);

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      expect(await round).to.include({ outcome: 'pulled', stored: 2 });
      expect(await a.store.digests()).to.deep.equal(await b.store.digests());
      const asked = net.sent.find((s) => s.type === 'fluxsetrequest').message.buckets;
      expect(asked).to.have.members([...new Set([setReconciler.bucketOf('x1'), setReconciler.bucketOf('x2')])]);
    });

    it('a later version replaces a member, and an earlier one never does', async () => {
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127', { store: memoryStore([member('old', 1), member('new', 9)]) });
      const b = net.add('10.0.0.2:16127', { store: memoryStore([member('old', 5), member('new', 3)]) });
      net.connect(a, b);

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      await round;
      expect(a.store.held.get('old').version).to.equal(5);
      expect(a.store.held.get('new').version).to.equal(9);
    });

    it('checks no signature of a member it already holds at that version', async () => {
      const net = makeNetwork({ batchSize: 100 });
      // Two members of one bucket: the bucket differs, and is sent whole.
      let sameBucket = 0;
      while (setReconciler.bucketOf(`same${sameBucket}`) !== setReconciler.bucketOf('more')) sameBucket += 1;
      const same = [member(`same${sameBucket}`, 2)];
      const a = net.add('10.0.0.1:16127', { store: memoryStore(same) });
      const b = net.add('10.0.0.2:16127', { store: memoryStore([...same, member('more', 1)]) });
      net.connect(a, b);

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      await round;
      const verified = a.verify.getCalls().flatMap((call) => call.args[0].map((m) => m.data.id));
      expect(verified).to.deep.equal(['more']);
    });

    it('stores nothing its own verification refuses', async () => {
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127', { verify: async (ms) => ms.map((m) => m.data.id !== 'forged') });
      const b = net.add('10.0.0.2:16127', { store: memoryStore([member('forged', 1), member('real', 1)]) });
      net.connect(a, b);

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      expect(await round).to.include({ stored: 1 });
      expect([...a.store.held.keys()]).to.deep.equal(['real']);
    });

    it('a union set adds what it lacks and never replaces a member', async () => {
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127', { merge: 'union', store: memoryStore([member('kept', 1)]) });
      const b = net.add('10.0.0.2:16127', { merge: 'union', store: memoryStore([member('kept', 8), member('added', 1)]) });
      net.connect(a, b);

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      await round;
      expect(a.store.held.get('kept').version).to.equal(1);
      expect(a.store.held.has('added')).to.equal(true);
    });

    it('answers only once every numbered batch has been stored', async () => {
      const members = Array.from({ length: 9 }, (_, i) => member(`m${i}`, 1));
      const net = makeNetwork({ batchSize: 2 });
      const a = net.add('10.0.0.1:16127');
      const b = net.add('10.0.0.2:16127', { store: memoryStore(members) });
      net.connect(a, b);

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      expect(await round).to.include({ outcome: 'pulled', stored: 9 });
      expect(net.sent.filter((s) => s.type === 'fluxsetsync').map((s) => s.message.seq)).to.deep.equal([0, 1, 2, 3, 4]);
    });

    it('takes every batch when the last arrives first', async () => {
      const members = Array.from({ length: 7 }, (_, i) => member(`m${i}`, 1));
      const net = makeNetwork({ batchSize: 2 });
      const a = net.add('10.0.0.1:16127');
      const b = net.add('10.0.0.2:16127', { store: memoryStore(members) });
      net.connect(a, b);
      const held = [];
      const { deliver } = net;
      net.deliver = (from, to, message) => {
        if (message.type !== 'fluxsetsync') return deliver(from, to, message);
        held.push([from, to, message]);
        if (message.done) held.reverse().forEach((args) => deliver(...args));
        return undefined;
      };

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      expect(await round).to.include({ outcome: 'pulled', stored: 7 });
    });

    it('a batch that never arrives ends the round on its deadline, not as answered', async () => {
      const net = makeNetwork({ batchSize: 1, timeoutMs: 100 });
      const a = net.add('10.0.0.1:16127');
      const b = net.add('10.0.0.2:16127', { store: memoryStore([member('p', 1), member('q', 1), member('r', 1)]) });
      net.connect(a, b);
      // Keep the final batch from arriving.
      const { deliver } = net;
      net.deliver = (from, to, message) => (message.type === 'fluxsetsync' && message.done ? undefined : deliver(from, to, message));

      const round = nextRound(a);
      a.sync.peerConnected(b.key);
      expect(await round).to.include({ outcome: 'timeout' });
    });
  });

  it('a member pulled through a round reaches a peer whose round with this node had already ended', async () => {
    const net = makeNetwork();
    const source = net.add('10.0.0.1:16127', { store: memoryStore([member('fresh', 1)]) });
    const middle = net.add('10.0.0.2:16127');
    const far = net.add('10.0.0.3:16127');
    net.connect(middle, far);
    const firstRound = nextRound(far);
    far.sync.peerConnected(middle.key);
    expect(await firstRound).to.include({ outcome: 'matched' });

    const reached = once(far.bus, 'setSync:round');
    net.connect(source, middle);
    middle.sync.peerConnected(source.key);
    const [round] = await reached;
    expect(round).to.include({ peer: middle.key, outcome: 'pulled', stored: 1 });
    expect(far.store.held.has('fresh')).to.equal(true);
  });

  describe('who is asked', () => {
    it('never asks a peer that does not claim the set', async () => {
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127');
      const b = net.add('10.0.0.2:16127', { store: memoryStore([member('n', 1)]) });
      net.connect(a, b, { capabilities: ['appStateSync'] });

      a.sync.peerConnected(b.key);
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(net.sent).to.deep.equal([]);
    });

    it('never asks a peer that is not a listed node', async () => {
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127', { listed: (k) => k !== '10.0.0.9:16127' });
      const listener = net.add('10.0.0.9:16127', { store: memoryStore([member('n', 1)]) });
      net.connect(a, listener);

      const round = nextRound(a);
      a.sync.peerConnected(listener.key);
      expect(await round).to.include({ outcome: 'notListed' });
      expect(net.sent).to.deep.equal([]);
    });

    it('a peer whose connection ends mid-round is not waited for, and the next peer is asked', async () => {
      const net = makeNetwork({ timeoutMs: 5000 });
      const a = net.add('10.0.0.1:16127');
      const gone = net.add('10.0.0.2:16127');
      const next = net.add('10.0.0.3:16127', { store: memoryStore([member('n', 1)]) });
      net.connect(a, gone);
      net.connect(a, next);
      net.dropped.add('fluxsetindex');

      const first = nextRound(a);
      a.sync.peerConnected(gone.key);
      a.sync.peerConnected(next.key);
      await new Promise((resolve) => { setImmediate(resolve); });
      a.sync.peerDisconnected(gone.key, 1);
      expect(await first).to.include({ peer: gone.key, outcome: 'gone' });
      net.dropped.clear();
      expect(await nextRound(a)).to.include({ peer: next.key, outcome: 'pulled', stored: 1 });
    });
  });

  describe('answering', () => {
    it('ignores a request for buckets out of range or repeated', async () => {
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127');
      const b = net.add('10.0.0.2:16127', { store: memoryStore([member('n', 1)]) });
      net.connect(a, b);
      const peerA = b.peers.get(a.key);
      const base = {
        type: 'fluxsetrequest', version: 1, set: SET, correlationId: 'c',
      };
      await b.sync.handleRequest({ data: { ...base, buckets: [setReconciler.DEFAULT_BUCKETS] } }, peerA);
      await b.sync.handleRequest({ data: { ...base, buckets: [1, 1] } }, peerA);
      await b.sync.handleRequest({ data: { ...base, buckets: [] } }, peerA);
      await b.sync.handleRequest({ data: { ...base, set: 'unknown', buckets: [1] } }, peerA);
      expect(net.sent).to.deep.equal([]);
    });

    it('ignores an answer it did not ask for', () => {
      const net = makeNetwork();
      const a = net.add('10.0.0.1:16127');
      const b = net.add('10.0.0.2:16127');
      net.connect(a, b);
      a.sync.handleSync({
        data: {
          type: 'fluxsetsync', version: 1, set: SET, correlationId: 'never', seq: 0, messages: [{ data: { id: 'x', v: 1 } }], done: true,
        },
      }, a.peers.get(b.key));
      expect(a.store.held.size).to.equal(0);
    });
  });

  it('refuses a set declared twice, or without a merge', () => {
    const net = makeNetwork();
    const a = net.add('10.0.0.1:16127');
    const declaration = {
      name: SET, capability: SET, merge: 'latestWins', identify: () => null, versionOf: () => 0, verify: async () => [], store: memoryStore(),
    };
    expect(() => a.sync.declare(declaration)).to.throw(/declared twice/);
    expect(() => a.sync.declare({ ...declaration, name: 'other', merge: 'whatever' })).to.throw(/no merge/);
  });

  describe('mongoStore', () => {
    // eslint-disable-next-line global-require
    const setSync = require('../../ZelBack/src/services/setSync');
    // eslint-disable-next-line global-require
    const dbHelper = require('../../ZelBack/src/services/dbHelper');
    const collection = 'setsynctest';
    let store;

    before(requireMongo);
    after(async () => {
      const database = dbHelper.databaseConnection()?.db(config.database.appsglobal.database);
      if (database) await database.collection(collection).drop().catch(() => {});
      await releaseMongo();
    });
    beforeEach(async () => {
      await dbHelper.databaseConnection().db(config.database.appsglobal.database).collection(collection).deleteMany({});
      store = setSync.mongoStore({ collection, fields: (message) => ({ tag: message.data.tag }) });
    });

    const signed = (id, v, tag = 'x') => ({ data: { id, v, tag } });

    it('keeps the later of two versions, whichever arrives first', async () => {
      expect(await store.apply(signed('a', 5), 'a', 5, setSync.MERGE.LATEST_WINS)).to.equal(true);
      expect(await store.apply(signed('a', 3), 'a', 3, setSync.MERGE.LATEST_WINS)).to.equal(false);
      expect(await store.apply(signed('a', 5), 'a', 5, setSync.MERGE.LATEST_WINS)).to.equal(false);
      expect(await store.apply(signed('a', 8, 'y'), 'a', 8, setSync.MERGE.LATEST_WINS)).to.equal(true);
      const held = await store.get('a');
      expect(held).to.include({ version: 8, tag: 'y', bucket: setReconciler.bucketOf('a') });
    });

    it('a union member is never replaced', async () => {
      expect(await store.apply(signed('u', 1), 'u', 1, setSync.MERGE.UNION)).to.equal(true);
      expect(await store.apply(signed('u', 9), 'u', 9, setSync.MERGE.UNION)).to.equal(false);
      expect((await store.get('u')).version).to.equal(1);
    });

    it('digests move with every write and match a set computed from the same members', async () => {
      const empty = await store.digests();
      await store.apply(signed('a', 1), 'a', 1, setSync.MERGE.LATEST_WINS);
      await store.apply(signed('b', 2), 'b', 2, setSync.MERGE.LATEST_WINS);
      const two = await store.digests();
      expect(two).to.not.deep.equal(empty);
      expect(two).to.deep.equal(setReconciler.bucketDigests([{ i: 'a', v: 1 }, { i: 'b', v: 2 }], { identityOf: (m) => m.i, versionOf: (m) => m.v }));
      await store.remove(['b']);
      expect(await store.digests()).to.deep.equal(setReconciler.bucketDigests([{ i: 'a', v: 1 }], { identityOf: (m) => m.i, versionOf: (m) => m.v }));
    });

    it('serves a bucket as the stored messages, and versions by identity', async () => {
      await store.apply(signed('a', 1), 'a', 1, setSync.MERGE.LATEST_WINS);
      expect(await store.bucket(setReconciler.bucketOf('a'))).to.deep.equal([signed('a', 1)]);
      expect([...(await store.versions(['a', 'missing'])).entries()]).to.deep.equal([['a', 1]]);
      expect(await store.identities()).to.deep.equal(['a']);
    });
  });
});
