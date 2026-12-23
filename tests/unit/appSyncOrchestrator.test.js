const { expect } = require('chai');
const sinon = require('sinon');
const { resetGlobalState } = require('./fixtures/globalState');
const { EventEmitter } = require('events');
const proxyquire = require('proxyquire').noCallThru();
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');

describe('AppSyncOrchestrator', () => {
  let AppSyncOrchestrator;
  let STATES;
  let EVENTS;
  let appSyncEvents;
  let blockEmitter;
  let peerEmitter;
  let clock;
  let getEligibleSyncPeersStub;
  let proxyquireMap;
  let loadWithConfig;
  let connections;
  let nextConnectionId;
  let removed;
  let logStub;
  let syncMissingHashesStub;
  let hashesDueStub;
  let getMissingHashesStub;
  let reindexStub;
  let droppedListeners = [];
  let globalStateStub;
  let checkAndNotifyStub;
  let startBroadcastingStub;
  let resetHashSyncForUpgradeStub;
  let dbHelperStub;
  let findOneAndUpdateStub;
  let getFluxNodePublicKeyStub;
  let getFluxNodePrivateKeyStub;
  let signMessageStub;

  // A peer is a CONNECTION, not an address. FluxPeerSocket stamps each one
  // with an id so a request written into one socket can be told from whatever
  // dials in next under the same ip:port.
  function makePeer(key) {
    nextConnectionId += 1;
    connections.set(key, nextConnectionId);
    return {
      key, connectionId: nextConnectionId, send: sinon.stub(), remoteCapabilities: new Set(['sessionRevocationsSync', 'appInstructionsSync']),
    };
  }

  function makeEligiblePeers(count) {
    const peers = [];
    for (let i = 0; i < count; i += 1) {
      peers.push(makePeer(`10.0.0.${i + 1}:16127`));
    }
    return peers;
  }

  const defaultBootContext = {
    machineRebooted: false,
    downtimeMs: 0,
    cleanShutdown: true,
    currentBootId: 'test-boot-id-12345',
    firstBoot: false,
  };

  // Which peers have been asked is the orchestrator's own record now, so the
  // manager side of the seam is only what FluxPeerManager actually offers:
  // the peers worth asking, and which connection is currently held to each.
  function makePeerOptions(overrides = {}) {
    return {
      getEligibleSyncPeers: getEligibleSyncPeersStub,
      onPeerEvent: (event, cb) => peerEmitter.on(event, cb),
      offPeerEvent: (event, cb) => peerEmitter.removeListener(event, cb),
      ...overrides,
    };
  }

  // What FluxPeerManager.remove() does: the peer goes and the removal is
  // ANNOUNCED. The announcement is the half that matters to anything waiting
  // on that peer for an answer - without it the wait can only end at a
  // deadline, which is the whole point of saying so.
  function removePeer(key) {
    const connectionId = connections.get(key) ?? null;
    connections.delete(key);
    // It leaves the peer map, so getEligibleSyncPeers stops offering it - a
    // fake that goes on returning a peer whose socket closed lets the code
    // re-ask a peer production could not have offered.
    removed.add(key);
    peerEmitter.emit('peerDisconnected', key, connectionId);
  }

  // What FluxPeerManager.add() does when a peer is already there: the old
  // socket is dropped and a NEW one takes the same key. The address does not
  // move and the count does not change, so the only thing that says anything
  // happened is the connection ending - which the manager now announces.
  function reconnectPeer(key) {
    const previous = connections.get(key) ?? null;
    const peer = makePeer(key);
    peerEmitter.emit('peerDisconnected', key, previous);
    peerEmitter.emit('peerConnected', key, peer.connectionId);
    return peer;
  }

  // A completion carries the peer it came from, exactly as the response
  // handlers emit it - they have had the key all along. Distinct peers here, so
  // a test that means "three peers answered" says so rather than relying on a
  // count that three answers from one peer would also satisfy.
  function completeAllTypes(count, types = ['apprunning', 'appinstalling', 'apperrors', 'apptemp', 'sessionrevocations']) {
    for (let i = 0; i < count; i += 1) {
      for (const type of types) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, type, `10.0.0.${i + 1}:16127`);
      }
    }
  }

  // The app instructions are asked for once the registry is rebuilt and the
  // revocations are synced, so they are answered after the rest.
  async function completeEveryStream(count) {
    completeAllTypes(count);
    await clock.tickAsync(0);
    completeAllTypes(count, ['appinstructions']);
    await clock.tickAsync(0);
  }

  // THE BLOCK FALLBACK ONLY RUNS WITH PEERS, so a test whose subject is the
  // fallback has to say the peer set is up or it is asserting on a timer that
  // cannot advance. The eligible list is left alone - usually empty - because
  // connected peers and peers eligible to answer a state sync are different
  // sets: a node can hold twelve of the first and none of the second, which is
  // exactly the "no sync peers available" case several of these tests mean.
  function peersUp(count = 12) {
    peerEmitter.emit('peerThresholdReached', count);
  }

  // Every orchestrator a test makes, stopped after it: one left started goes on
  // answering the shared gates it subscribes to.
  let made = [];

  const LISTENING = ['apptemp', 'apprunning', 'appinstalling', 'apperrors'];
  const STREAMS = [...LISTENING, 'sessionrevocations', 'appinstructions'];
  const everyStreamComplete = () => STREAMS.every((stream) => globalStateStub.syncStream(stream).ready);
  const everyListeningStreamComplete = () => LISTENING.every((stream) => globalStateStub.syncStream(stream).ready);
  const anyStreamComplete = () => STREAMS.some((stream) => globalStateStub.syncStream(stream).ready);
  // The same listening time for every stream.
  const listenEvery = (minutes) => ({
    appSyncListenMinutes: Object.fromEntries(LISTENING.map((stream) => [stream, minutes])),
  });

  function makeOrchestrator(overrides = {}) {
    const orchestrator = new AppSyncOrchestrator({ blockEmitter, ...makePeerOptions(), ...overrides });
    orchestrator.onMessageCapabilityChange(true);
    made.push(orchestrator);
    return orchestrator;
  }

  beforeEach(() => {
    clock = sinon.useFakeTimers({ shouldAdvanceTime: false });
    blockEmitter = new EventEmitter();
    peerEmitter = new EventEmitter();
    getEligibleSyncPeersStub = sinon.stub().returns([]);
    connections = new Map();
    nextConnectionId = 0;
    removed = new Set();

    logStub = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    syncMissingHashesStub = sinon.stub().resolves({ resolved: 0, missing: 0, unreachable: 0 });
    hashesDueStub = sinon.stub().resolves(false);
    getMissingHashesStub = sinon.stub().resolves([]);
    reindexStub = sinon.stub().resolves();
    // The real module. appDatabase stays closed - the assertions below are about the
    // orchestrator opening it - and only the boot-settled wait is spied, so a
    // test does not sit on a gate nothing here opens.
    droppedListeners = [];
    globalStateStub = resetGlobalState();
    sinon.stub(globalStateStub, 'waitForBootContainerStateSettled').resolves();
    checkAndNotifyStub = sinon.stub().resolves();
    startBroadcastingStub = sinon.stub();
    resetHashSyncForUpgradeStub = sinon.stub().resolves(0);
    findOneAndUpdateStub = sinon.stub().resolves();
    dbHelperStub = {
      databaseConnection: sinon.stub().returns({ db: sinon.stub().returns({}) }),
      onQuickClient: sinon.stub().callsFake((database) => ({ ...database, client: 'quick' })),
      findOneInDatabase: sinon.stub().resolves(null),
      findOneAndUpdateInDatabase: findOneAndUpdateStub,
    };
    getFluxNodePublicKeyStub = sinon.stub().resolves('04testpubkey1234567890');
    getFluxNodePrivateKeyStub = sinon.stub().resolves('L1testprivkey');
    signMessageStub = sinon.stub().returns('fakesig==');

    const appSyncEventsModule = require('../../ZelBack/src/services/utils/appSyncEvents');
    ({ appSyncEvents, EVENTS } = appSyncEventsModule);
    appSyncEvents.removeAllListeners();

    // Kept so a test that needs a different config can reload the module with
    // the same doubles - the module reads its constants once, at require time.
    proxyquireMap = {
      'fs': { promises: { readFile: sinon.stub().resolves('test-boot-id-12345\n') } },
      '../../lib/log': logStub,
      '../dbHelper': dbHelperStub,
      './appHashSyncService': { syncMissingHashes: syncMissingHashesStub, hashesDue: hashesDueStub, getMissingHashes: getMissingHashesStub, resetHashSyncForUpgrade: resetHashSyncForUpgradeStub },
      './tempMessageHold': { drained: sinon.stub().resolves() },
      './heldAppMessages': {
        onDropped: (listener) => {
          droppedListeners.push(listener);
          return () => droppedListeners.splice(droppedListeners.indexOf(listener), 1);
        },
      },
      './peerNotification': {
        checkAndNotifyPeersOfRunningApps: checkAndNotifyStub,
        startBroadcasting: startBroadcastingStub,
        stopBroadcasting: sinon.stub().resolves(),
      },
      '../appDatabase/registryManager': {
        reindexGlobalAppsInformation: reindexStub,
      },
      '../utils/globalState': globalStateStub,
      '../utils/peerCodec': {
        MSG_TYPE: {
          REQUEST_TEMP_MESSAGES: 0x20, REQUEST_APP_RUNNING: 0x21, REQUEST_APP_INSTALLING: 0x22, REQUEST_APP_INSTALLING_ERRORS: 0x23, REQUEST_SESSION_REVOCATIONS: 0x24, REQUEST_APP_INSTRUCTIONS: 0x25,
        },
        buildSyncSignatureMessage: sinon.stub().returns('testmsg'),
        encodeRequestTempMessages: sinon.stub().returns(Buffer.alloc(9, 0x20)),
        encodeRequestAppRunning: sinon.stub().returns(Buffer.alloc(9, 0x21)),
        encodeRequestAppInstalling: sinon.stub().returns(Buffer.alloc(9, 0x22)),
        encodeRequestAppInstallingErrors: sinon.stub().returns(Buffer.alloc(9, 0x23)),
        encodeRequestSessionRevocations: sinon.stub().returns(Buffer.alloc(9, 0x24)),
        encodeRequestAppInstructions: sinon.stub().returns(Buffer.alloc(9, 0x25)),
      },
      '../utils/nodeSigner': {
        nodeSigner: async () => {
          const pubKey = await getFluxNodePublicKeyStub();
          const privKey = await getFluxNodePrivateKeyStub();
          if (!pubKey || typeof pubKey !== 'string' || !privKey || typeof privKey !== 'string') return null;
          return { pubKey, sign: (message) => signMessageStub(message, privKey) };
        },
      },
      '../utils/appSyncEvents': appSyncEventsModule,
    };

    loadWithConfig = (fluxappsOverrides, overrides = {}) => {
      const realConfig = require('config');
      const config = {
        ...realConfig,
        ...overrides,
        database: realConfig.database,
        fluxapps: { ...realConfig.fluxapps, ...fluxappsOverrides },
      };
      return proxyquire('../../ZelBack/src/services/appMessaging/appSyncOrchestrator', {
        ...proxyquireMap,
        config,
        '../utils/syncStreams': proxyquire('../../ZelBack/src/services/utils/syncStreams', { config }),
      });
    };

    ({ AppSyncOrchestrator, STATES } = proxyquire('../../ZelBack/src/services/appMessaging/appSyncOrchestrator', proxyquireMap));
  });

  afterEach(async () => {
    await Promise.all(made.map((orchestrator) => orchestrator.stop().catch(() => {})));
    made = [];
    clock.restore();
    sinon.restore();
  });

  describe('state machine', () => {
    it('should start in INITIALIZING state', () => {
      const orchestrator = makeOrchestrator();
      expect(orchestrator.state).to.equal(STATES.INITIALIZING);
    });

    it('should transition to SYNCING on first blockReceived', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.SYNCING);
    });

    it('should log sync started on first blockReceived', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(logStub.info.calledWith('AppSyncOrchestrator - Sync started')).to.be.true;
    });

    it('should call syncMissingHashes on first blockReceived', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(syncMissingHashesStub.calledOnce).to.be.true;
    });

    it('should call reindexGlobalAppsInformation after sync', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(reindexStub.calledOnce).to.be.true;
    });

    it('should open appDatabase after sync', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(globalStateStub.appDatabase.ready).to.be.true;
    });

    it('keeps the app database current while the local database does not answer, nothing being lost', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(globalStateStub.appDatabase.ready, 'fixture: synced').to.be.true;
      const rebuilds = reindexStub.callCount;

      globalStateStub.localDatabase.close('no answer');
      globalStateStub.localDatabase.open('answered');
      await clock.tickAsync(0);

      expect(globalStateStub.appDatabase.ready).to.be.true;
      expect(orchestrator.state).to.not.equal(STATES.DEGRADED);
      expect(reindexStub.callCount, 'the app database was rebuilt').to.equal(rebuilds);
      await orchestrator.stop();
    });

    it('syncs the app database again once app messages the database did not write are dropped', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      const rebuilds = reindexStub.callCount;

      droppedListeners.forEach((listener) => listener('the local database is lost'));
      expect(globalStateStub.appDatabase.ready).to.be.false;
      expect(orchestrator.state).to.equal(STATES.RESYNCING);
      await clock.tickAsync(0);

      expect(reindexStub.callCount, 'the app database was not rebuilt').to.be.above(rebuilds);
      expect(globalStateStub.appDatabase.ready).to.be.true;
      await orchestrator.stop();
    });

    it('should log DB ready after reindex', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(logStub.info.calledWith('AppSyncOrchestrator - DB ready')).to.be.true;
    });
  });

  describe('peer threshold events', () => {
    it('should call getEligibleSyncPeers on peerThresholdReached', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      expect(getEligibleSyncPeersStub.calledOnce).to.be.true;
    });

    it('should start apprunning broadcast on peerThresholdReached', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      expect(startBroadcastingStub.calledOnce).to.be.true;
    });

    it('starts announcing while boot has not settled: each announcement waits for boot\'s decision itself', async () => {
      globalStateStub.waitForBootContainerStateSettled.returns(new Promise(() => {}));
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      expect(startBroadcastingStub.calledOnce).to.be.true;
    });

    it('should start sync from the latched level when the threshold edge fired before start', async () => {
      // peerThresholdReached is edge-triggered and latched in FluxPeerManager:
      // if peers connected before start() subscribed, the edge never re-fires.
      // start() must read the level after subscribing — no edge is emitted here.
      const orchestrator = makeOrchestrator({ isAboveThreshold: () => true });
      orchestrator.start(defaultBootContext);
      await clock.tickAsync(0);
      expect(getEligibleSyncPeersStub.calledOnce).to.be.true;
      expect(startBroadcastingStub.calledOnce).to.be.true;
    });

    it('should not start sync from the level when the threshold has not been reached', async () => {
      const orchestrator = makeOrchestrator({ isAboveThreshold: () => false });
      orchestrator.start(defaultBootContext);
      await clock.tickAsync(0);
      expect(getEligibleSyncPeersStub.called).to.be.false;
    });

    it('should transition to DEGRADED on peersBelowThreshold when READY', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);


      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      if (orchestrator.state === STATES.READY) {
        peerEmitter.emit('peersBelowThreshold', 3);
        expect(orchestrator.state).to.equal(STATES.DEGRADED);
      }
    });

    it('should emit readinessLost on degradation', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      const spy = sinon.spy();
      appSyncEvents.on(EVENTS.READINESS_LOST, spy);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      if (orchestrator.state === STATES.READY) {
        peerEmitter.emit('peersBelowThreshold', 3);
        expect(spy.calledOnce).to.be.true;
      }
    });
  });

  describe('sync requests', () => {
    it('should send all 4 request types to eligible peers', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      for (const peer of peers) {
        expect(peer.send.callCount).to.equal(5);
      }
    });

    it('should sign each version 2 request for the peer it goes to, and ask no peer the list does not show', async () => {
      // eslint-disable-next-line global-require
      const codec = require('../../ZelBack/src/services/utils/peerCodec');
      const FROM = `${'0f'.repeat(32)}:3`;
      const CERT = Buffer.alloc(69, 9).toString('base64');
      const SIGNATURE = Buffer.alloc(65, 8).toString('base64');
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const listedAt = new Map([[peers[0].key, `${'01'.repeat(32)}:0`], [peers[1].key, `${'02'.repeat(32)}:1`]]);
      const signedTexts = [];
      ({ AppSyncOrchestrator } = proxyquire('../../ZelBack/src/services/appMessaging/appSyncOrchestrator', {
        ...proxyquireMap,
        '../utils/peerCodec': codec,
        '../utils/nodeSigner': {
          nodeSigner: async () => ({
            version: 2,
            from: FROM,
            cert: CERT,
            sign: async (text) => { signedTexts.push(text); return SIGNATURE; },
          }),
        },
        '../fluxCommunicationUtils': { collateralAt: async (key) => listedAt.get(key) ?? null },
      }));

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      expect(peers[2].send.called, 'a peer the list shows nothing at was asked').to.equal(false);
      for (const peer of peers.slice(0, 2)) {
        expect(peer.send.callCount).to.equal(5);
        const types = peer.send.args.map(([frame]) => {
          const decoded = codec.decodeSignedSyncRequest(frame);
          expect(decoded).to.include({
            version: 2, from: FROM, to: listedAt.get(peer.key), cert: CERT, signature: SIGNATURE,
          });
          expect(signedTexts).to.include(codec.buildSyncSignatureMessageV2(decoded.type, 0, decoded.requestTimestamp, FROM, decoded.to));
          return decoded.type;
        });
        expect(types).to.have.members([0x20, 0x21, 0x22, 0x23, 0x24]);
      }
    });

    // A pool that cannot be filled yet is still worth part-filling. Waiting for
    // enough candidates to arrive before asking ANY of them was a road out of
    // the request path that sent nothing at all, and the answers it declined to
    // collect are exactly the ones that would have been banked by the time the
    // rest of the fleet showed up.
    it('asks the peers it has, even when there are fewer than the requirement', async () => {
      const peers = makeEligiblePeers(2);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      for (const peer of peers) {
        expect(peer.send.callCount, 'a peer that could have answered was not asked').to.equal(5);
      }
    });

    // A node asks one peer, the connection dies before the bytes leave, and the
    // request is lost silently - a send into a closing socket does not throw. The
    // peer was recorded as asked, so every later pass filtered it out, logged
    // "No new eligible sync peers to ask" and asked nobody. The node stayed
    // SYNCING and never reached READY, permanently, from one lost message.
    //
    // Seen on a real fleet: 74ms for one direction of the same 3-node fleet, 30s
    // and zero completions for the other, and that log line 15 times in another
    // suite's node.
    //
    // What ends the stranding is the SLOT being freed, not the peer being
    // offered again: a peer that dropped mid-attempt has had its turn, and the
    // deficit it leaves behind is filled by someone who has not.
    it('fills the slot from another peer when a connection went away before it answered', async () => {
      const peers = makeEligiblePeers(3);
      const spares = ['10.0.0.7:16127', '10.0.0.8:16127', '10.0.0.9:16127'].map(makePeer);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      const asked = peers.filter((p) => p.send.called);
      expect(asked.length).to.be.greaterThan(0);

      // The peer goes. The request it was sent is gone with it and no answer
      // will ever arrive.
      // Both, so the test can tell a peer being SKIPPED from one simply not
      // being offered: under the rule this replaced, the dropped peers become
      // candidates again and are the first thing a pass reaches for.
      getEligibleSyncPeersStub.returns([...asked, ...spares]);
      asked.forEach((p) => p.send.resetHistory());
      asked.forEach((p) => removePeer(p.key));
      await clock.tickAsync(0);

      expect(spares.some((p) => p.send.called), 'the slot a dropped peer freed was never refilled').to.equal(true);
      expect(asked.some((p) => p.send.called), 'a peer that dropped mid-attempt was asked again').to.equal(false);
    });

    it('should not ask the same peer twice in the same cycle', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // Second threshold event — same peers returned, but already asked
      peerEmitter.emit('peerThresholdReached', 15);
      await clock.tickAsync(0);

      for (const peer of peers) {
        expect(peer.send.callCount).to.equal(5);
      }
    });

    it('should reset asked peers on degradation', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);


      // Get to READY via block-count fallback
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      if (orchestrator.state === STATES.READY) {
        // Degrade and recover — peers should be asked again
        peerEmitter.emit('peersBelowThreshold', 3);
        const sendCountBefore = peers[0].send.callCount;
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        expect(peers[0].send.callCount).to.be.greaterThan(sendCountBefore);
      }
    });
  });

  // The pool of outstanding requests equalled the requirement exactly: three
  // asked, three completions needed, no spare. When one asked peer's connection
  // went away the request went with it and nothing re-asked - the only trigger
  // was `peerThresholdReached`, a latched edge that had already been spent and
  // that is cleared only below the DEGRADED level, so the count never fell.
  // The node then waited for the block timer: 125 minutes in SYNCING with the
  // spawner paused, observed on a three-node fleet booting 50ms apart.
  describe('re-driving the sync when a peer joins', () => {
    it('asks a peer that joins after an asked one was lost, with no second threshold edge', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      for (const peer of peers) expect(peer.send.callCount).to.equal(5);

      // What remove() does: the mark dies with the connection, and the peer is
      // no longer eligible because it is no longer in the peer map.
      removePeer(peers[0].key);
      const joiner = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub.returns([peers[1], peers[2], joiner]);

      // No threshold event. The latch fired before the loss and the count never
      // dropped below DEGRADED, so on `development` nothing happens here.
      peerEmitter.emit('peerConnected', joiner.key, 99);
      await clock.tickAsync(0);

      expect(joiner.send.callCount, 'the peer that joined was never asked').to.equal(5);
    });

    it('sends nothing when a peer joins and the pool is still whole', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // Nothing was lost, so nothing is owed. A boot brings peers in steadily
      // and every one of them arrives here; asking on each is the over-asking
      // this must not become - two extra event-log streams per node boot,
      // fleet-wide and permanently, to cover a rare case.
      const joiner = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub.returns([...peers, joiner]);
      peerEmitter.emit('peerConnected', joiner.key, 99);
      await clock.tickAsync(0);

      expect(joiner.send.called, 'a joining peer was asked while the pool was whole').to.equal(false);
      for (const peer of peers) expect(peer.send.callCount).to.equal(5);
    });

    it('asks the shortfall and no more when several peers are available', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // Two of the three go; one asked peer is still outstanding, so the
      // deficit is two - not a fresh round of three.
      removePeer(peers[0].key);
      removePeer(peers[1].key);
      const joiners = [makePeer('10.0.0.7:16127'), makePeer('10.0.0.8:16127'), makePeer('10.0.0.9:16127')];
      getEligibleSyncPeersStub.returns([peers[2], ...joiners]);

      peerEmitter.emit('peerConnected', joiners[0].key, 99);
      await clock.tickAsync(0);

      const asked = joiners.filter((p) => p.send.called);
      expect(asked.length, 'asked a different number of peers than were missing').to.equal(2);
      expect(peers[2].send.callCount, 'the peer still outstanding was asked twice').to.equal(5);
    });

    it('asks nobody once the state sync is complete', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      completeAllTypes(3);
      await clock.tickAsync(0);

      // Completion clears the marks, so without the state-sync guard every
      // later join looks like a pool that owes three requests - and it is the
      // ALREADY-ASKED peers it would ask again, since they come first in the
      // eligible list. Asserting only that the joiner is quiet passes on the
      // slice order rather than on the guard, so count every peer.
      const before = peers.map((p) => p.send.callCount);
      const joiner = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub.returns([...peers, joiner]);
      peerEmitter.emit('peerConnected', joiner.key, 99);
      await clock.tickAsync(0);

      expect(joiner.send.called, 'a joining peer was asked after the sync was complete').to.equal(false);
      expect(peers.map((p) => p.send.callCount), 'peers were asked again after the sync was complete').to.deep.equal(before);
    });

    it('does not ask before the threshold has started the sync', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      // Peers arrive before the threshold is crossed. The first ask belongs to
      // the threshold edge; joining early must not bring it forward.
      peerEmitter.emit('peerConnected', peers[0].key, 99);
      await clock.tickAsync(0);

      for (const peer of peers) expect(peer.send.called, 'asked before the sync had started').to.equal(false);
    });

    // The pool was part-filled because that was all there was, so the join
    // completes it rather than starting it. The peers already asked are not
    // asked again, which is the record doing its job.
    it('asks a joiner for the shortfall a part-filled pool still carries', async () => {
      const peers = makeEligiblePeers(2);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      for (const peer of peers) expect(peer.send.callCount).to.equal(5);

      const joiner = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub.returns([...peers, joiner]);
      peerEmitter.emit('peerConnected', joiner.key, 99);
      await clock.tickAsync(0);

      for (const peer of peers) expect(peer.send.callCount, 'an outstanding request was sent twice').to.equal(5);

      for (const peer of [...peers, joiner]) {
        expect(peer.send.callCount, 'the fleet reached three eligible peers and still asked nobody').to.equal(5);
      }
    });
  });

  // Completion needs MIN_SYNC_COMPLETIONS answers because three peers' views of
  // the network are what make the result trustworthy. Counting answers rather
  // than peers meant one peer could satisfy all three, and the node concluded
  // it had surveyed the network when it had surveyed one node.
  describe('a completion is a peer, not a tally', () => {
    const driveToRequests = async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      return orchestrator;
    };

    it('does not complete on three answers from one peer', async () => {
      const orchestrator = await driveToRequests();

      for (let i = 0; i < 3; i += 1) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apprunning', '10.0.0.1:16127');
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'appinstalling', '10.0.0.1:16127');
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apperrors', '10.0.0.1:16127');
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apptemp', '10.0.0.1:16127');
      }
      await clock.tickAsync(0);

      expect(orchestrator.state, 'one peer answering three times completed the sync').to.equal(STATES.SYNCING);
    });

    it('completes on the same nine answers spread across three peers', async () => {
      const orchestrator = await driveToRequests();

      completeAllTypes(3);
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.READY);
    });

    // The response handlers have the key and always had it. A completion
    // arriving without one means that path stopped saying, and absorbing it
    // silently is how the tally came back.
    it('refuses a completion that cannot be attributed to a peer', async () => {
      const orchestrator = await driveToRequests();

      for (let i = 0; i < 3; i += 1) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apprunning');
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'appinstalling');
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apperrors');
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apptemp');
      }
      await clock.tickAsync(0);

      expect(orchestrator.state, 'unattributed completions were counted').to.equal(STATES.SYNCING);
      expect(logStub.error.called, 'an unattributable completion was absorbed silently').to.equal(true);
    });
  });

  // NOTHING IS HOLDING THE RECONCILER'S PROMISE. Its five triggers all call and
  // return, and one of them is a timer, so a throw inside a pass is a rejection
  // with no owner - which node raises to the process handler in apiServer, and
  // that answers by exiting the node.
  describe('a reconcile pass that fails does not take the node with it', () => {
    const driveToThreshold = async (orchestrator) => {
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
    };

    it('reports a failed pass instead of leaving a rejection with no owner', async () => {
      const rejections = [];
      const onRejection = (reason) => rejections.push(reason);
      process.on('unhandledRejection', onRejection);
      getEligibleSyncPeersStub = sinon.stub().throws(new Error('the peer list is unavailable'));

      const orchestrator = makeOrchestrator();
      try {
        await driveToThreshold(orchestrator);
        await clock.tickAsync(0);
      } finally {
        process.removeListener('unhandledRejection', onRejection);
        await orchestrator.stop();
      }

      expect(rejections, 'a failed pass left a rejection nobody was holding').to.deep.equal([]);
      expect(
        logStub.error.calledWith(sinon.match(/Reconcile pass failed: the peer list is unavailable/)),
        'a failed pass went unreported',
      ).to.equal(true);
    });

    // The pass gives up; the reconciler does not. A pool left short by a failed
    // pass is filled by the next trigger, which is what the two passes that
    // already return early rely on too.
    it('asks again on the next trigger after a pass has failed', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub();
      getEligibleSyncPeersStub.onFirstCall().throws(new Error('the peer list is unavailable'));
      getEligibleSyncPeersStub.returns(peers);

      const orchestrator = makeOrchestrator();
      await driveToThreshold(orchestrator);

      expect(peers.some((p) => p.send.called), 'a pass that threw still sent requests').to.equal(false);

      peerEmitter.emit('peerConnected', peers[0].key, 99);
      await clock.tickAsync(0);

      expect(peers.every((p) => p.send.called), 'the reconciler stopped after one pass failed').to.equal(true);
      await orchestrator.stop();
    });
  });

  // A STREAM WITH A HOLE IN IT IS NOT A SURVEY. A chunk this node cannot
  // attribute ends the peer's request where a refusal or a stall would, rather
  // than being stepped over and the rest of the answer counted.
  describe('a peer whose response cannot be verified is replaced', () => {
    it('ends the request and asks another peer', async () => {
      const peers = makeEligiblePeers(3);
      const spare = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      getEligibleSyncPeersStub.returns([peers[1], peers[2], spare]);
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_UNVERIFIED, peers[0].key);
      await clock.tickAsync(0);

      expect(spare.send.called, 'a peer that sent an unverifiable chunk kept its slot').to.equal(true);
      expect(
        orchestrator.isSyncResponseWanted(peers[0]),
        'a peer whose stream had a hole in it was still being waited on',
      ).to.equal(false);
      await orchestrator.stop();
    });

    it('ends the request and asks another peer when its response cannot be recorded', async () => {
      const peers = makeEligiblePeers(3);
      const spare = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      getEligibleSyncPeersStub.returns([peers[1], peers[2], spare]);
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, 'apprunning', peers[0].key);
      await clock.tickAsync(0);

      expect(spare.send.callCount, 'the spare was asked for more than the stream that failed').to.equal(1);
      expect(spare.send.firstCall.args[0][0], 'the spare was not asked for apprunning').to.equal(0x21);
      expect(orchestrator.isSyncResponseWanted(peers[0], 'apprunning'), 'the rest of an unrecorded response was still being taken')
        .to.equal(false);
      expect(orchestrator.isSyncResponseWanted(peers[0], 'apptemp'), 'a failure on one stream ended the peer\'s others')
        .to.equal(true);
      await orchestrator.stop();
    });

    // The response path has the key and always had it. One arriving without a
    // peer means that path stopped saying, which is a fault to report.
    it('refuses to act on an unverifiable response that names no peer', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_UNVERIFIED);
      await clock.tickAsync(0);

      expect(orchestrator.isSyncResponseWanted(peers[0]), 'an unattributed failure closed a peer\'s request')
        .to.equal(true);
      expect(logStub.error.called, 'an unattributable failure was absorbed silently').to.equal(true);
      await orchestrator.stop();
    });
  });

  // EACH STREAM IS CREDITED BY ITSELF. A peer's request for one stream closes
  // when that stream is delivered, and its other streams go on being admitted.
  describe('each stream a peer delivers is credited by itself', () => {
    const driveToRequests = async (peers) => {
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      return orchestrator;
    };

    it('does not credit a stream whose request ended while its last message was being stored', async () => {
      const orchestrator = await driveToRequests(makeEligiblePeers(3));
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_WRITE_FAILED, 'apprunning', makeEligiblePeers(3)[0].key);
      await clock.tickAsync(0);

      completeAllTypes(3, ['apprunning', 'appinstalling', 'apperrors', 'apptemp', 'sessionrevocations']);
      await clock.tickAsync(0);

      expect(orchestrator.state, 'a peer was credited after its request had ended').to.equal(STATES.SYNCING);
      expect(globalStateStub.syncStream('apprunning').ready, 'apprunning counted the ended request').to.equal(false);
      expect(globalStateStub.syncStream('appinstalling').ready, 'a failure on apprunning held back appinstalling').to.equal(true);
    });

    it('a canary: the same completions with every request open complete the sync', async () => {
      const orchestrator = await driveToRequests(makeEligiblePeers(3));

      completeAllTypes(3, ['apprunning', 'appinstalling', 'apperrors', 'apptemp', 'sessionrevocations']);
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.READY);
    });

    it('is not ready until apptemp is in, as the spawner reads it', async () => {
      const orchestrator = await driveToRequests(makeEligiblePeers(3));

      completeAllTypes(3, ['apprunning', 'appinstalling', 'apperrors']);
      await clock.tickAsync(0);

      expect(orchestrator.state, 'ready without the pending registrations')
        .to.equal(STATES.SYNCING);

      completeAllTypes(3, ['apptemp']);
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.READY);
    });

    it('is ready without apperrors, which the spawner does not read', async () => {
      const orchestrator = await driveToRequests(makeEligiblePeers(3));

      completeAllTypes(3, ['apprunning', 'appinstalling', 'apptemp']);
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.READY);
      expect(globalStateStub.syncStream('apperrors').ready).to.equal(false);
      expect(orchestrator.syncAttempt(), 'the attempt ended with apperrors still short').to.equal('open');
    });

    it('closes a delivered stream and goes on admitting the peer\'s others', async () => {
      const peers = makeEligiblePeers(3);
      const orchestrator = await driveToRequests(peers);

      for (const type of ['apprunning', 'appinstalling', 'apperrors']) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, type, peers[0].key);
      }
      await clock.tickAsync(0);

      expect(orchestrator.isSyncResponseWanted(peers[0], 'apprunning'), 'a delivered stream was still being waited on')
        .to.equal(false);
      expect(orchestrator.isSyncResponseWanted(peers[0], 'apptemp'), 'the delivered streams cut off one still arriving')
        .to.equal(true);
      expect(orchestrator.isSyncArrivalWanted(peers[0])).to.equal(true);

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apptemp', peers[0].key);
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'sessionrevocations', peers[0].key);
      await clock.tickAsync(0);

      expect(
        orchestrator.isSyncResponseWanted(peers[0]),
        'a peer that had delivered everything was still being waited on',
      ).to.equal(false);
      await orchestrator.stop();
    });
  });

  // THE SESSION LOG IS HELD, NOT HEARD. Below sessionRevocationsFromHeight no
  // revocation exists anywhere, so a confirmed node that sees such a block as the
  // tip with its peer set up holds the whole log from then on; above it, a node
  // holds the log only by syncing it, and loses it with its peer set.
  describe('the session log', () => {
    const FROM = 2555010;
    async function nodeAt(options = {}) {
      const mod = loadWithConfig({}, { sessionRevocationsFromHeight: FROM });
      const orchestrator = new mod.AppSyncOrchestrator({ blockEmitter, ...makePeerOptions() });
      orchestrator.onMessageCapabilityChange(options.confirmed ?? true);
      await orchestrator.start(defaultBootContext);
      if (options.peers ?? true) peersUp();
      await clock.tickAsync(0);
      return { mod, orchestrator };
    }
    const holds = () => globalStateStub.syncStream('sessionrevocations').ready;

    it('is held once a confirmed node with its peers sees a tip below the height', async () => {
      await nodeAt();
      expect(holds(), 'held before any block').to.equal(false);
      blockEmitter.emit('blocksProcessed', FROM - 1);
      await clock.tickAsync(0);
      expect(holds()).to.equal(true);
      expect(globalStateStub.syncStream('appinstructions').ready, 'the instructions, also empty below the height, were not held').to.equal(true);
      blockEmitter.emit('blocksProcessed', FROM + 5);
      await clock.tickAsync(0);
      expect(holds(), 'the log was let go as the chain passed the height').to.equal(true);
    });

    it('is not held from a tip at or above the height', async () => {
      await nodeAt();
      blockEmitter.emit('blocksProcessed', FROM);
      await clock.tickAsync(0);
      expect(holds()).to.equal(false);
    });

    it('is not held by a node without its peers', async () => {
      await nodeAt({ peers: false });
      blockEmitter.emit('blocksProcessed', FROM - 1);
      await clock.tickAsync(0);
      expect(holds(), 'held with nobody to hear revocations from').to.equal(false);
    });

    it('is not held by a node not confirmed on chain, whose daemon may be behind the network', async () => {
      await nodeAt({ confirmed: false });
      blockEmitter.emit('blocksProcessed', FROM - 1);
      await clock.tickAsync(0);
      expect(holds()).to.equal(false);
    });

    it('is let go with the peer set, and not held again above the height', async () => {
      await nodeAt();
      blockEmitter.emit('blocksProcessed', FROM - 1);
      await clock.tickAsync(0);
      expect(holds()).to.equal(true);
      peerEmitter.emit('peersBelowThreshold', 1);
      await clock.tickAsync(0);
      expect(holds(), 'kept the log while not hearing revocations').to.equal(false);
      peersUp();
      blockEmitter.emit('blocksProcessed', FROM + 1);
      await clock.tickAsync(0);
      expect(holds(), 'held the log again without syncing it').to.equal(false);
    });

    it('is held once the peer set is up, with no block, on a network with no session log', async () => {
      const mod = loadWithConfig({}, { sessionRevocationsFromHeight: null });
      const orchestrator = new mod.AppSyncOrchestrator({ blockEmitter, ...makePeerOptions() });
      orchestrator.onMessageCapabilityChange(false);
      await orchestrator.start(defaultBootContext);
      expect(holds(), 'held with nobody to hear revocations from').to.equal(false);
      peersUp();
      await clock.tickAsync(0);
      expect(holds()).to.equal(true);
      expect(globalStateStub.syncStream('appinstructions').ready).to.equal(true);
    });

    it('is not held when the peer set comes up on a network whose log has a height, until a tip below it', async () => {
      await nodeAt();
      expect(holds()).to.equal(false);
    });

    it('is asked only of peers that serve it', async () => {
      const peers = makeEligiblePeers(3);
      peers[0].remoteCapabilities = new Set();
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();
      await clock.tickAsync(0);
      const asked = (peer) => peer.send.getCalls().map((call) => call.args[0][0]);
      expect(asked(peers[0]), 'a peer that does not serve the log was asked for it').to.not.include(0x24);
      expect(asked(peers[1])).to.include(0x24);
      await orchestrator.stop();
    });
  });

  // An app instruction is verified against the registry and, a delegate's, against
  // the revocations, so the instructions are asked for once both are in.
  describe('the app instructions', () => {
    const asked = (peer) => peer.send.getCalls().map((call) => call.args[0][0]);
    const askedForInstructions = (peers) => peers.filter((peer) => asked(peer).includes(0x25)).length;

    it('are not asked for before the registry is rebuilt, with every other stream synced', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      completeAllTypes(3);
      await clock.tickAsync(0);
      expect(askedForInstructions(peers), 'asked before the registry was rebuilt').to.equal(0);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(askedForInstructions(peers)).to.equal(3);
      await orchestrator.stop();
    });

    it('are not asked for before the revocations are synced, with the registry rebuilt', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      completeAllTypes(3, ['apprunning', 'appinstalling', 'apperrors', 'apptemp']);
      await clock.tickAsync(0);
      expect(askedForInstructions(peers), 'asked before the revocations were synced').to.equal(0);

      completeAllTypes(3, ['sessionrevocations']);
      await clock.tickAsync(0);
      expect(askedForInstructions(peers)).to.equal(3);
      await orchestrator.stop();
    });

    it('are asked only of peers that serve them', async () => {
      const peers = makeEligiblePeers(4);
      peers[0].remoteCapabilities = new Set(['sessionRevocationsSync']);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      completeAllTypes(3);
      await clock.tickAsync(0);
      expect(asked(peers[0]), 'a peer that does not serve the instructions was asked for them').to.not.include(0x25);
      expect(askedForInstructions(peers)).to.equal(3);
      await orchestrator.stop();
    });

    it('do not hold the budget open while they wait on the registry', async () => {
      getEligibleSyncPeersStub = sinon.stub().returns(makeEligiblePeers(3));
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      completeAllTypes(3);
      await clock.tickAsync(120000 + 1);
      expect(logStub.warn.getCalls().map((c) => String(c.args[0])).join(), 'the budget ran out on a stream no peer was asked for').to.not.include('Sync timeout');
      expect(orchestrator.syncAttempt()).to.equal('open');
      await orchestrator.stop();
    });
  });

  // A STREAM'S POOL IS ITS OWN. A peer joining after some streams are synced is
  // asked only for the streams still short.
  describe('a peer is asked only for the streams still short', () => {
    it('asks a joining peer for the one stream a timeout left short', async () => {
      const peers = makeEligiblePeers(3);
      const late = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      completeAllTypes(3, ['apprunning', 'appinstalling', 'apperrors', 'sessionrevocations']);
      completeAllTypes(2, ['apptemp']);
      await clock.tickAsync(0);
      expect(orchestrator.isSyncResponseWanted(peers[2], 'apptemp')).to.equal(true);

      // peers[2] never answers apptemp; its first-response deadline (a twelfth
      // of the 120 s budget) takes the slot back.
      getEligibleSyncPeersStub.returns([...peers, late]);
      await clock.tickAsync(120000 / 12 + 1);

      expect(late.send.callCount, 'the late peer was asked for streams already synced').to.equal(1);
      expect(late.send.firstCall.args[0][0]).to.equal(0x20);
      await orchestrator.stop();
    });
  });

  // A peer that declines has ANSWERED, and the answer is not a completion. It
  // leaves the candidate pool for that connection, so the deficit #requestSyncs
  // asks against opens by one and someone who may actually know gets asked.
  describe('a peer that declines is replaced', () => {
    it('asks another peer when one declines', async () => {
      const peers = makeEligiblePeers(3);
      const spare = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      for (const peer of peers) expect(peer.send.callCount).to.equal(5);

      // Declining takes it out of the eligible list, exactly as the flag on the
      // socket takes it out of getEligibleSyncPeers.
      getEligibleSyncPeersStub.returns([peers[1], peers[2], spare]);
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, 'apprunning', peers[0].key);
      await clock.tickAsync(0);

      expect(spare.send.callCount, 'a peer declined and nobody else was asked, or the spare was asked for more').to.equal(1);
      expect(spare.send.firstCall.args[0][0]).to.equal(0x21);
      expect(orchestrator.isSyncResponseWanted(peers[0], 'apptemp'), 'declining one stream ended the peer\'s others').to.equal(true);
    });

    it('asks a peer that declined one stream for another stream it has not been asked for', async () => {
      const peers = makeEligiblePeers(3);
      const late = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // peers[0] declines apprunning and late is asked for it. Then peers[1]
      // declines apptemp: late has had no turn at apptemp, so it is asked for it
      // too, and no peer is asked twice for one stream.
      getEligibleSyncPeersStub.returns([...peers, late]);
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, 'apprunning', peers[0].key);
      await clock.tickAsync(0);
      expect(late.send.callCount).to.equal(1);

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, 'apptemp', peers[1].key);
      await clock.tickAsync(0);

      expect(late.send.callCount, 'a peer asked for apprunning was not then asked for apptemp').to.equal(2);
      expect(late.send.secondCall.args[0][0]).to.equal(0x20);
      expect(peers[0].send.callCount, 'a peer was asked twice for one stream').to.equal(5);
    });

    it('does not start a second round for a refusal from a peer it never asked', async () => {
      const peers = makeEligiblePeers(3);
      const spare = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // Nothing was marked, so the pool never lost a member. The deficit is what
      // decides, and a whole pool owes nothing however the pass was reached.
      getEligibleSyncPeersStub.returns([...peers, spare]);
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, 'apprunning', '203.0.113.1:16127');
      await clock.tickAsync(0);

      expect(spare.send.called).to.equal(false);
      for (const peer of peers) expect(peer.send.callCount).to.equal(5);
    });

    it('replaces a peer once however many types it declines', async () => {
      const peers = makeEligiblePeers(3);
      const spares = [makePeer('10.0.0.7:16127'), makePeer('10.0.0.8:16127'), makePeer('10.0.0.9:16127')];
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // A node refuses every stream when it refuses any, and the passes after
      // the first find the pool already topped up.
      getEligibleSyncPeersStub.returns([peers[1], peers[2], ...spares]);
      for (const type of ['apprunning', 'appinstalling', 'apperrors', 'apptemp', 'sessionrevocations']) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, type, peers[0].key);
      }
      await clock.tickAsync(0);

      const asked = spares.filter((p) => p.send.called);
      expect(asked.length, 'one declining peer pulled in more than one replacement').to.equal(1);
    });

    it('asks nobody more once the state sync is complete', async () => {
      const peers = makeEligiblePeers(3);
      const spare = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      completeAllTypes(3);
      await clock.tickAsync(0);

      getEligibleSyncPeersStub.returns([peers[1], peers[2], spare]);
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, 'apprunning', peers[0].key);
      await clock.tickAsync(0);

      expect(spare.send.called).to.equal(false);
    });

    it('reports a refusal that names no peer instead of absorbing it', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, 'apprunning');
      await clock.tickAsync(0);

      expect(logStub.error.called, 'a refusal with no peer was absorbed silently').to.equal(true);
    });

    it('stops listening for refusals on stop', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      await orchestrator.stop();

      expect(appSyncEvents.listenerCount(EVENTS.EPHEMERAL_SYNC_REFUSED)).to.equal(0);
    });
  });

  // The sync responder reads this to decide whether its own answer is worth
  // another node's survey. It has to follow the rule, not a copy of it.
  describe('the state-sync verdict is published for the responder', () => {
    it('is false while the sync is incomplete and true once it completes', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      expect(anyStreamComplete(), 'authoritative before anyone answered').to.equal(false);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      await completeEveryStream(3);

      expect(everyStreamComplete()).to.equal(true);
    });

    it('publishes each stream as it completes, by itself', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      completeAllTypes(3, ['appinstalling']);
      await clock.tickAsync(0);

      expect(STREAMS.filter((stream) => globalStateStub.syncStream(stream).ready)).to.deep.equal(['appinstalling']);
    });

    it('goes false again when the peers go and the sync is reset', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      await completeEveryStream(3);
      expect(everyStreamComplete()).to.equal(true);

      peerEmitter.emit('peersBelowThreshold', 3);
      await clock.tickAsync(0);

      expect(anyStreamComplete(), 'a degraded node still claimed authority').to.equal(false);
    });

    // Authority is a claim about a network this orchestrator is tracking, and
    // the guards that answer a peer's sync request read it from a global that
    // outlives the instance.
    it('drops authority when it stops', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      await completeEveryStream(3);
      expect(everyStreamComplete()).to.equal(true);

      await orchestrator.stop();

      expect(anyStreamComplete(), 'a stopped orchestrator still claimed authority').to.equal(false);
    });

    // A harness suite holds a node here so that it goes on refusing peers'
    // requests for a stream after its own sync has every answer it needs for it.
    // Each stream passes the checkpoint by itself; release lets every one held go.
    describe('the authority checkpoint', () => {
      let held;
      let publish;
      const release = () => held.splice(0).forEach((resolve) => resolve());

      beforeEach(() => {
        held = [];
        sinon.stub(fluxEventBus, 'isCheckpointHeld')
          .callsFake((name) => name === fluxEventBus.Checkpoint.APPSYNC_BEFORE_AUTHORITATIVE);
        sinon.stub(fluxEventBus, 'checkpoint').callsFake((name) => (name === fluxEventBus.Checkpoint.APPSYNC_BEFORE_AUTHORITATIVE
          ? new Promise((resolve) => { held.push(resolve); })
          : Promise.resolve()));
        publish = sinon.stub(fluxEventBus, 'publish');
      });

      const allComplete = () => publish.getCalls().filter((c) => c.args[0] === 'ephemeralSync:allComplete');
      const authorityHolds = () => fluxEventBus.checkpoint.getCalls()
        .filter((c) => c.args[0] === fluxEventBus.Checkpoint.APPSYNC_BEFORE_AUTHORITATIVE).length;

      it('stays unauthoritative while held, and completes once on release', async () => {
        const peers = makeEligiblePeers(4);
        getEligibleSyncPeersStub = sinon.stub().returns(peers);
        const orchestrator = makeOrchestrator();
        orchestrator.start(defaultBootContext);
        blockEmitter.emit('blocksProcessed', 2555000);
        await clock.tickAsync(0);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);

        completeAllTypes(3);
        await clock.tickAsync(0);
        expect(authorityHolds()).to.equal(STREAMS.length - 1);
        expect(anyStreamComplete(), 'authoritative while held').to.equal(false);

        // A fourth peer answering while held is recorded, and pauses nothing more.
        completeAllTypes(4);
        await clock.tickAsync(0);
        expect(authorityHolds()).to.equal(STREAMS.length - 1);
        expect(allComplete()).to.have.lengthOf(0);

        // Released, the revocations are synced and the instructions asked for.
        release();
        await clock.tickAsync(0);
        completeAllTypes(3, ['appinstructions']);
        await clock.tickAsync(0);
        expect(authorityHolds()).to.equal(STREAMS.length);
        expect(globalStateStub.syncStream('appinstructions').ready, 'authoritative while held').to.equal(false);

        release();
        await clock.tickAsync(0);
        expect(everyStreamComplete()).to.equal(true);
        expect(allComplete()).to.have.lengthOf(1);
        await orchestrator.stop();
      });

      it('completes the attempt that replaced one still held', async () => {
        const peers = makeEligiblePeers(3);
        getEligibleSyncPeersStub = sinon.stub().returns(peers);
        const orchestrator = makeOrchestrator();
        orchestrator.start(defaultBootContext);
        blockEmitter.emit('blocksProcessed', 2555000);
        await clock.tickAsync(0);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        completeAllTypes(3);
        await clock.tickAsync(0);
        peerEmitter.emit('peersBelowThreshold', 1);
        await clock.tickAsync(0);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        blockEmitter.emit('blocksProcessed', 2555001);
        await clock.tickAsync(0);
        completeAllTypes(3);
        await clock.tickAsync(0);

        release();
        await clock.tickAsync(0);
        release();
        await clock.tickAsync(0);
        completeAllTypes(3, ['appinstructions']);
        await clock.tickAsync(0);
        release();
        await clock.tickAsync(0);

        expect(allComplete(), 'the second attempt\'s answers were dropped').to.have.lengthOf(1);
        await orchestrator.stop();
      });

      it('completes nothing on release after the attempt was reset', async () => {
        const peers = makeEligiblePeers(3);
        getEligibleSyncPeersStub = sinon.stub().returns(peers);
        const orchestrator = makeOrchestrator();
        orchestrator.start(defaultBootContext);
        blockEmitter.emit('blocksProcessed', 2555000);
        await clock.tickAsync(0);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        completeAllTypes(3);
        await clock.tickAsync(0);

        peerEmitter.emit('peersBelowThreshold', 1);
        await clock.tickAsync(0);
        expect(orchestrator.state, 'fixture: losing the peer set did not reset the attempt').to.equal(STATES.DEGRADED);

        release();
        await clock.tickAsync(0);
        expect(anyStreamComplete(), 'a reset attempt completed on release').to.equal(false);
        expect(allComplete()).to.have.lengthOf(0);
        await orchestrator.stop();
      });

      it('completes nothing on release after it stopped', async () => {
        const peers = makeEligiblePeers(3);
        getEligibleSyncPeersStub = sinon.stub().returns(peers);
        const orchestrator = makeOrchestrator();
        orchestrator.start(defaultBootContext);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        completeAllTypes(3);
        await clock.tickAsync(0);

        await orchestrator.stop();
        release();
        await clock.tickAsync(0);
        expect(anyStreamComplete(), 'a stopped orchestrator completed on release').to.equal(false);
        expect(allComplete()).to.have.lengthOf(0);
      });
    });
  });

  describe('where the state-sync attempt stands', () => {
    it('is open until every answer it needs is in, then complete', async () => {
      getEligibleSyncPeersStub = sinon.stub().returns(makeEligiblePeers(3));
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      expect(orchestrator.syncAttempt()).to.equal('open');

      completeAllTypes(3);
      await clock.tickAsync(0);
      expect(orchestrator.syncAttempt(), 'complete without the instructions').to.equal('open');

      completeAllTypes(3, ['appinstructions']);
      await clock.tickAsync(0);
      expect(orchestrator.syncAttempt()).to.equal('complete');
      await orchestrator.stop();
    });

    it('is budgetSpent once the budget runs out unanswered, and asks a peer that joins after nothing', async () => {
      const peers = makeEligiblePeers(4);
      getEligibleSyncPeersStub = sinon.stub().returns(peers.slice(0, 3));
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      await clock.tickAsync(120000 + 1);
      expect(orchestrator.syncAttempt()).to.equal('budgetSpent');

      getEligibleSyncPeersStub.returns(peers);
      peerEmitter.emit('peerConnected', peers[3].key, 99);
      await clock.tickAsync(0);
      expect(peers[3].send.called, 'a node with its budget spent asked a peer that joined').to.equal(false);
      await orchestrator.stop();
    });

    it('opens again when the peers go and come back', async () => {
      getEligibleSyncPeersStub = sinon.stub().returns(makeEligiblePeers(3));
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      await completeEveryStream(3);
      expect(orchestrator.syncAttempt()).to.equal('complete');

      peerEmitter.emit('peersBelowThreshold', 3);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      expect(orchestrator.syncAttempt()).to.equal('open');
      await orchestrator.stop();
    });
  });

  // The block fallback was two literals, so no fleet could have a node that
  // was able to answer a sync request from the moment it started - and on a
  // fleet where every node is still syncing, every node declines every other
  // and they all wait out 250 blocks.
  describe('the block fallback is configured, not hardcoded', () => {
    it('is authoritative from the moment it starts when told to wait no blocks', async () => {
      const mod = loadWithConfig(listenEvery(0));
      const orchestrator = new mod.AppSyncOrchestrator({
        blockEmitter, ...makePeerOptions(),
      });
      orchestrator.onMessageCapabilityChange(true);

      await orchestrator.start(defaultBootContext);

      expect(everyListeningStreamComplete(), 'a node told to wait no blocks still declined').to.equal(true);
    });

    it('is not authoritative at start on the production budget', async () => {
      const mod = loadWithConfig(listenEvery(125));
      const orchestrator = new mod.AppSyncOrchestrator({
        blockEmitter, ...makePeerOptions(),
      });
      orchestrator.onMessageCapabilityChange(true);

      await orchestrator.start(defaultBootContext);

      expect(anyStreamComplete()).to.equal(false);
    });

    it('reaches readiness on the configured number of blocks rather than 250', async () => {
      const mod = loadWithConfig(listenEvery(2));
      getEligibleSyncPeersStub = sinon.stub().returns([]);
      const orchestrator = new mod.AppSyncOrchestrator({
        blockEmitter, ...makePeerOptions(),
      });
      orchestrator.onMessageCapabilityChange(true);
      await orchestrator.start(defaultBootContext);
      peersUp();

      // 2 minutes at 2 blocks a minute, so the fourth block is past it and the
      // 250th is not the bar any more.
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 1; i <= 4; i += 1) blockEmitter.emit('blocksProcessed', 2555000 + i);
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(mod.STATES.READY);
      expect(everyListeningStreamComplete()).to.equal(true);
    });

    it('completes apptemp by listening only once what is held has been checked', async () => {
      let checked;
      proxyquireMap['./tempMessageHold'].drained = sinon.stub().returns(new Promise((resolve) => { checked = resolve; }));
      const mod = loadWithConfig(listenEvery(2));
      getEligibleSyncPeersStub = sinon.stub().returns([]);
      const orchestrator = new mod.AppSyncOrchestrator({
        blockEmitter, ...makePeerOptions(),
      });
      orchestrator.onMessageCapabilityChange(true);
      await orchestrator.start(defaultBootContext);
      peersUp();

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 1; i <= 4; i += 1) blockEmitter.emit('blocksProcessed', 2555000 + i);
      await clock.tickAsync(0);
      expect(orchestrator.state, 'ready with messages unchecked').to.not.equal(mod.STATES.READY);
      expect(globalStateStub.syncStream('apptemp').ready, 'apptemp complete with messages unchecked').to.equal(false);
      expect(globalStateStub.syncStream('apprunning').ready, 'the held messages held back apprunning').to.equal(true);

      checked();
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(mod.STATES.READY);
      expect(everyListeningStreamComplete()).to.equal(true);
    });

    it('leaves apptemp closed when the peers go while what is held is being checked', async () => {
      let checked;
      proxyquireMap['./tempMessageHold'].drained = sinon.stub().returns(new Promise((resolve) => { checked = resolve; }));
      const mod = loadWithConfig(listenEvery(2));
      const orchestrator = new mod.AppSyncOrchestrator({ blockEmitter, ...makePeerOptions() });
      orchestrator.onMessageCapabilityChange(true);
      await orchestrator.start(defaultBootContext);
      peersUp();
      for (let i = 0; i <= 4; i += 1) blockEmitter.emit('blocksProcessed', 2555000 + i);
      await clock.tickAsync(0);
      expect(globalStateStub.syncStream('apprunning').ready, 'fixture: the listening time was not reached').to.equal(true);

      peerEmitter.emit('peersBelowThreshold', 2);
      checked();
      await clock.tickAsync(0);

      expect(LISTENING.filter((stream) => globalStateStub.syncStream(stream).ready)).to.deep.equal([]);
    });

    it('tells a stream\'s subscribers once when it is held and once when the peers go, and why', async () => {
      const mod = loadWithConfig(listenEvery(2));
      const orchestrator = new mod.AppSyncOrchestrator({ blockEmitter, ...makePeerOptions() });
      orchestrator.onMessageCapabilityChange(true);
      await orchestrator.start(defaultBootContext);
      const edges = [];
      const unsubscribe = globalStateStub.syncStream('apprunning').onChange((held, why) => edges.push([held, why]));
      peersUp();
      for (let i = 0; i <= 8; i += 1) blockEmitter.emit('blocksProcessed', 2555000 + i);
      await clock.tickAsync(0);

      peerEmitter.emit('peersBelowThreshold', 2);
      await clock.tickAsync(0);
      unsubscribe();

      expect(edges).to.deep.equal([[true, 'heard for 2 minutes'], [false, 'The peer set was lost: degraded, spawner paused']]);
    });
  });

  // EACH STREAM IS HEARD FOR ITS OWN LIFETIME. A stream whose messages live
  // longer takes longer to hold by listening, and readiness waits only for the
  // streams the spawner reads.
  describe('each stream listens for its own lifetime', () => {
    async function listeningNode(listen) {
      const mod = loadWithConfig({ appSyncListenMinutes: listen });
      const orchestrator = new mod.AppSyncOrchestrator({ blockEmitter, ...makePeerOptions() });
      orchestrator.onMessageCapabilityChange(true);
      await orchestrator.start(defaultBootContext);
      peersUp();
      await clock.tickAsync(0);
      return { mod, orchestrator };
    }
    async function driveBlocks(from, count) {
      for (let i = 0; i < count; i += 1) blockEmitter.emit('blocksProcessed', from + i);
      await clock.tickAsync(0);
    }
    const complete = () => LISTENING.filter((stream) => globalStateStub.syncStream(stream).ready);

    it('completes each stream when it has been heard for its own minutes', async () => {
      await listeningNode({
        appinstalling: 1, apptemp: 2, apprunning: 3, apperrors: 4,
      });

      await driveBlocks(2555000, 2);
      expect(complete()).to.deep.equal(['appinstalling']);
      await driveBlocks(2555002, 2);
      expect(complete()).to.deep.equal(['apptemp', 'appinstalling']);
      await driveBlocks(2555004, 2);
      expect(complete()).to.deep.equal(['apptemp', 'apprunning', 'appinstalling']);
      await driveBlocks(2555006, 2);
      expect(complete()).to.deep.equal(LISTENING);
      expect(globalStateStub.syncStream('sessionrevocations').ready, 'the session log was held by listening').to.equal(false);
    });

    it('is ready once the spawner\'s streams are heard, with apperrors still short', async () => {
      const { mod, orchestrator } = await listeningNode({
        appinstalling: 2, apptemp: 2, apprunning: 2, apperrors: 1440,
      });

      await driveBlocks(2555000, 4);

      expect(orchestrator.state).to.equal(mod.STATES.READY);
      expect(globalStateStub.syncStream('apperrors').ready).to.equal(false);
    });

    it('a canary: is not ready while a spawner stream is still short', async () => {
      const { mod, orchestrator } = await listeningNode({
        appinstalling: 2, apptemp: 2, apprunning: 3, apperrors: 2,
      });

      await driveBlocks(2555000, 4);

      expect(orchestrator.state).to.equal(mod.STATES.SYNCING);
    });
  });

  // A PEERLESS NODE MUST NOT REACH SPAWNING READINESS. Every gate
  // #checkReadiness would hold a node at - hash sync, the DB rebuild, the state
  // sync - is waived by the block fallback, and #canSendMessages is on-chain
  // confirmation rather than anything to do with peers. So the fallback counter
  // IS the invariant: gate it and a node with nobody to learn from cannot
  // arrive, gate anything else and there are three other roads.
  //
  // Two minutes of fallback, so four blocks. Small enough that the arithmetic
  // is the assertion rather than a loop of 260.
  describe('the block fallback is time spent WITH PEERS, not uptime', () => {
    const FALLBACK_BLOCKS = 4;

    function makeAtTwoMinutes() {
      const mod = loadWithConfig(listenEvery(2));
      const orchestrator = new mod.AppSyncOrchestrator({ blockEmitter, ...makePeerOptions() });
      orchestrator.onMessageCapabilityChange(true);
      return { mod, orchestrator };
    }

    // The first block also starts the explorer, and #onBlocksProcessed counts it
    // as one because there is no previous height to difference against.
    async function driveBlocks(from, count) {
      for (let i = 0; i < count; i += 1) {
        blockEmitter.emit('blocksProcessed', from + i);
      }
      await clock.tickAsync(0);
    }

    it('never reaches READY with no peers, however many blocks arrive', async () => {
      const { mod, orchestrator } = makeAtTwoMinutes();
      await orchestrator.start(defaultBootContext);

      // Ten times the budget. The hash sync and DB rebuild both succeed here, so
      // the ONLY thing left between this node and READY is the fallback.
      await driveBlocks(2555000, FALLBACK_BLOCKS * 10);

      expect(orchestrator.state, 'a node with no peers reached spawning readiness').to.equal(mod.STATES.SYNCING);
      expect(anyStreamComplete(), 'it also offered to answer peers about app state').to.equal(false);
    });

    it('reaches READY on the budget once the peer set is up', async () => {
      const { mod, orchestrator } = makeAtTwoMinutes();
      await orchestrator.start(defaultBootContext);
      peersUp();
      await clock.tickAsync(0);

      await driveBlocks(2555000, FALLBACK_BLOCKS - 1);
      expect(orchestrator.state, 'three blocks is not four').to.equal(mod.STATES.SYNCING);

      await driveBlocks(2555000 + FALLBACK_BLOCKS - 1, 1);
      expect(orchestrator.state).to.equal(mod.STATES.READY);
    });

    it('starts the budget again from zero after the peer set is lost and recovered', async () => {
      const { mod, orchestrator } = makeAtTwoMinutes();
      await orchestrator.start(defaultBootContext);
      peersUp();
      await clock.tickAsync(0);

      await driveBlocks(2555000, 3);
      expect(orchestrator.state).to.equal(mod.STATES.SYNCING);

      peerEmitter.emit('peersBelowThreshold', 3);
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(mod.STATES.DEGRADED);

      peersUp();
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(mod.STATES.RESYNCING);

      // Three more. Six in total, which would be past the budget twice over if
      // the credit earned before the gap still counted.
      // Contiguous with the three above: #onBlocksProcessed credits the
      // DIFFERENCE between heights, so a gap in the numbers is a gap in blocks
      // and would hand this node the budget it is supposed to have lost.
      await driveBlocks(2555003, 3);
      expect(orchestrator.state, 'credit accumulated across a gap with no peers').to.equal(mod.STATES.RESYNCING);

      await driveBlocks(2555006, 1);
      expect(orchestrator.state).to.equal(mod.STATES.READY);
    });

    it('mirrors every state change into globalState', async () => {
      const { mod, orchestrator } = makeAtTwoMinutes();
      await orchestrator.start(defaultBootContext);
      peersUp();
      await clock.tickAsync(0);

      await driveBlocks(2555000, 1);
      expect(globalStateStub.appSyncState).to.equal(mod.STATES.SYNCING);

      peerEmitter.emit('peersBelowThreshold', 3);
      await clock.tickAsync(0);
      expect(globalStateStub.appSyncState).to.equal(mod.STATES.DEGRADED);

      peersUp();
      await clock.tickAsync(0);
      expect(globalStateStub.appSyncState).to.equal(mod.STATES.RESYNCING);

      await driveBlocks(2555001, FALLBACK_BLOCKS);
      expect(globalStateStub.appSyncState).to.equal(mod.STATES.READY);
    });

    // THE CASE NO STATE CHANGE MARKS. #onPeersDegraded only acts from READY and
    // SYNCING, so a node that has already recovered once - it is in RESYNCING -
    // and then loses its peers again transitions nowhere. Nothing about the
    // state machine records it, and before this fix nothing about the budget
    // did either: the level stayed latched from the recovery and the counter
    // went on advancing with no peers to advance it. It is the road to READY
    // with an empty peer set that survives every other guard.
    it('stops the budget when the peer set goes a second time, which moves no state', async () => {
      const { mod, orchestrator } = makeAtTwoMinutes();
      await orchestrator.start(defaultBootContext);
      peersUp();
      await clock.tickAsync(0);
      await driveBlocks(2555000, 3);

      peerEmitter.emit('peersBelowThreshold', 3);
      await clock.tickAsync(0);
      peersUp();
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(mod.STATES.RESYNCING);

      peerEmitter.emit('peersBelowThreshold', 2);
      await clock.tickAsync(0);
      expect(orchestrator.state, 'a second loss is meant to be invisible to the state machine').to.equal(mod.STATES.RESYNCING);

      await driveBlocks(2555003, FALLBACK_BLOCKS * 5);

      expect(orchestrator.state, 'a node with no peers reached READY through RESYNCING').to.equal(mod.STATES.RESYNCING);
      expect(anyStreamComplete()).to.equal(false);
    });

    // Between appSyncPeerThreshold (12) and appSyncDegradedThreshold (4)
    // FluxPeerManager emits NEITHER edge - that band is what the hysteresis is -
    // so a node oscillating between 5 and 11 peers reaches this class as
    // peerConnected/peerDisconnected and nothing else. Reading a raw count here
    // would reset the budget continuously and such a node would never finish.
    it('does not restart the budget for churn inside the hysteresis band', async () => {
      const { mod, orchestrator } = makeAtTwoMinutes();
      await orchestrator.start(defaultBootContext);
      peersUp();
      await clock.tickAsync(0);

      await driveBlocks(2555000, FALLBACK_BLOCKS - 1);

      for (let i = 0; i < 6; i += 1) {
        peerEmitter.emit('peerDisconnected', `10.0.0.${i + 1}:16127`, i + 1);
        peerEmitter.emit('peerConnected', `10.0.0.${i + 20}:16127`, i + 20);
      }
      await clock.tickAsync(0);

      await driveBlocks(2555000 + FALLBACK_BLOCKS - 1, 1);
      expect(orchestrator.state, 'peer churn short of the degraded threshold reset the budget').to.equal(mod.STATES.READY);
    });

    // A node that never reaches the threshold crosses neither peer edge, so the
    // budget standing still is the only symptom it has. Said once when it starts
    // and once when it stops, in both directions: a node that repeats it every
    // block is reporting a condition that has not changed, and one that says it
    // only once has nothing to say when the condition lifts.
    it('announces a stalled readiness budget on its edges, and only there', async () => {
      const { orchestrator } = makeAtTwoMinutes();
      await orchestrator.start(defaultBootContext);
      await clock.tickAsync(0);

      const stalls = () => logStub.warn.getCalls()
        .filter((c) => /Readiness budget not advancing/.test(c.args[0])).length;
      const resumes = () => logStub.info.getCalls()
        .filter((c) => /readiness budget is advancing again/.test(c.args[0])).length;

      // Never above the threshold: no peer event has fired and none will.
      await driveBlocks(2555000, 40);
      expect(stalls(), 'the stall was not reported, or was reported per block').to.equal(1);
      expect(resumes()).to.equal(0);

      peersUp();
      await clock.tickAsync(0);
      await driveBlocks(2555040, 5);
      expect(resumes(), 'the budget resumed without saying so, or said so repeatedly').to.equal(1);
      expect(stalls(), 'the stall was re-reported while peers were up').to.equal(1);

      // And it arms again, or a node that recovers once is silent ever after.
      // Asserted from RESYNCING rather than DEGRADED: a degraded node does not
      // process blocks at all, and its own transition already says why it is
      // held. RESYNCING with the peers gone again is the state that accrues
      // nothing and announces nothing on its own.
      peerEmitter.emit('peersBelowThreshold', 2);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      peerEmitter.emit('peersBelowThreshold', 2);
      await clock.tickAsync(0);

      await driveBlocks(2555045, 5);
      expect(stalls(), 'a second stall went unreported').to.equal(2);
      expect(resumes()).to.equal(1);
    });

    // A node past the fallback was answering peers' state-sync requests, and a
    // degrade takes that back. Not a loss - the claim the fallback buys is that
    // every holder of a running-app location has had time to announce itself TO
    // THIS NODE, and a node below four peers was not hearing them. It was
    // answering on a view it no longer had.
    it('stops answering peers about app state when the peer set goes', async () => {
      const { mod, orchestrator } = makeAtTwoMinutes();
      await orchestrator.start(defaultBootContext);
      peersUp();
      await clock.tickAsync(0);

      await driveBlocks(2555000, FALLBACK_BLOCKS);
      expect(orchestrator.state).to.equal(mod.STATES.READY);
      expect(everyListeningStreamComplete()).to.equal(true);

      peerEmitter.emit('peersBelowThreshold', 2);
      await clock.tickAsync(0);

      expect(anyStreamComplete(), 'a node that lost its peers still claimed a full view').to.equal(false);
    });
  });

  // ONE RECORD PER REQUEST, ONE THING THAT WRITES IT.
  //
  // "there is a request outstanding to this peer" used to be written down three
  // times - an asked-mark on the peer manager, a slot here, a declined flag on
  // the socket - by different code, cleared by different rules. Every way they
  // could disagree was a defect, and the four below are those ways.
  describe('the request record is the only account of what has been asked', () => {
    const STALL_MS = 30000;
    const SYNC_TIMEOUT_MS = 120000;

    // FluxPeerManager.add() emits peerThresholdReached and then peerConnected from
    // the same call, so the trigger that starts the sync and one that tops it
    // up land in the same tick. Choosing peers cannot be one uninterrupted step
    // - the signing key is fetched in the middle - so without the reconciler
    // holding the table both passes read an empty pool and both fill it.
    it('asks each peer once when the threshold crossing and the join it rode in on both land', async () => {
      const peers = makeEligiblePeers(6);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      peerEmitter.emit('peerConnected', peers[0].key, 99);
      await clock.tickAsync(0);

      const asked = peers.filter((p) => p.send.called);
      expect(asked.length, 'a boot asked more peers than the pool holds').to.equal(3);
      for (const peer of asked) {
        expect(peer.send.callCount, 'a peer was sent the same requests twice').to.equal(5);
      }
      await orchestrator.stop();
    });

    // A node below its degraded threshold has judged its own gossip
    // unreliable. Asking anyway would let it complete a survey from the peers
    // it has left and publish itself authoritative on the strength of them.
    it('stops asking once it has judged its own peer set unreliable', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      for (const peer of peers) expect(peer.send.callCount).to.equal(5);

      // Degrading throws the sync progress away, so every peer is a candidate
      // again and a pass that ran would re-ask them. Asserted on THAT rather
      // than on the joiner: the joiner sits fourth in a list of four and a pool
      // of three never reaches it, so it goes unasked either way.
      peerEmitter.emit('peersBelowThreshold', 1);
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.DEGRADED);

      const joiner = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub.returns([...peers, joiner]);
      peerEmitter.emit('peerConnected', joiner.key, 99);
      await clock.tickAsync(0);

      for (const peer of peers) {
        expect(peer.send.callCount, 'a degraded node asked its remaining peers for state').to.equal(5);
      }
      expect(joiner.send.called, 'a degraded node asked a joining peer for state').to.equal(false);
      expect(anyStreamComplete(), 'a degraded node still claimed authority').to.equal(false);
      await orchestrator.stop();
    });

    // And it starts again - a guard that stops the asking has to be shown to
    // let it resume, or it is indistinguishable from wedging the node.
    it('asks again once enough peers are back for the threshold to re-arm', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      peerEmitter.emit('peersBelowThreshold', 1);
      await clock.tickAsync(0);

      const recovered = makeEligiblePeers(3);
      getEligibleSyncPeersStub.returns(recovered);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      for (const peer of recovered) {
        expect(peer.send.callCount, 'a node that recovered its peers never asked again').to.equal(5);
      }
      await orchestrator.stop();
    });

    // WHAT THE RE-ENTRANCY GUARD BUYS, beyond holding the pool cap.
    //
    // It holds the cap: a pass counts the deficit, then fetches a signing key
    // before it can reserve anything, so a second pass admitted in that window
    // counts the same deficit and fills it twice - which is why deleting the
    // guard turns the double-ask test below red, not this one.
    //
    // This is the part only it does. A boot brings peers in a burst and every
    // one of them is a trigger, and each pass that reaches the await fetches
    // this node's signing key. One arrival, one key.
    it('fetches the signing key once however many triggers arrive together', async () => {
      const peers = makeEligiblePeers(6);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      getFluxNodePublicKeyStub.resetHistory();

      peerEmitter.emit('peerThresholdReached', 12);
      for (const peer of peers) peerEmitter.emit('peerConnected', peer.key, 99);
      await clock.tickAsync(0);

      expect(getFluxNodePublicKeyStub.callCount, 'a burst of joins fetched the node key once each').to.equal(1);
      await orchestrator.stop();
    });

    // WHAT THE RE-RUN BUYS, on its own.
    //
    // The guard stops a second pass running, but it does not stop the table
    // changing underneath the one that is: a deadline firing or a peer leaving
    // while the signing key is being fetched closes a request and widens the
    // deficit the pass already counted. Those triggers mark the table dirty
    // instead of acting, and the re-run is what then asks for the shortfall
    // they left. Without it the peer that went is not replaced until something
    // else happens to trigger, which on a quiet fleet is the block timer.
    it('replaces a peer that was lost while the signing key was being fetched', async () => {
      const peers = makeEligiblePeers(3);
      const spares = [makePeer('10.0.9.1:16127'), makePeer('10.0.9.2:16127')];
      getEligibleSyncPeersStub = sinon.stub().callsFake(
        () => [...peers, ...spares].filter((p) => !removed.has(p.key)),
      );

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      for (const peer of peers) expect(peer.send.callCount).to.equal(5);

      // The second key fetch is the one for the top-up below. While it is in
      // flight a second peer goes, so the deficit when the fetch returns is two
      // and not the one it was when the pass started.
      getFluxNodePublicKeyStub.onCall(1).callsFake(async () => {
        removePeer(peers[1].key);
        return '04testpubkey1234567890';
      });

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, 'apprunning', peers[0].key);
      await clock.tickAsync(0);

      const asked = spares.filter((p) => p.send.called).length;
      expect(asked, 'a peer lost during the key fetch went unreplaced').to.equal(2);
      await orchestrator.stop();
    });

    // A PASS THAT CANNOT SIGN COSTS NOTHING. Signing is the last thing that can
    // fail before a request goes out and it answers null rather than throwing,
    // so the signatures are taken before any record opens. Opening first leaves
    // a peer marked asked with a deadline armed against a request that was
    // never sent, and the attempt spends its budget waiting that out.
    it('asks the same peers again after a pass that could not sign', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      signMessageStub.returns(null);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      for (const peer of peers) expect(peer.send.callCount, 'a request went out unsigned').to.equal(0);

      signMessageStub.returns('fakesig==');
      peerEmitter.emit('peerConnected', peers[0].key, 99);
      await clock.tickAsync(0);

      for (const peer of peers) expect(peer.send.callCount, 'a peer was left marked asked by a pass that sent nothing').to.equal(5);
      await orchestrator.stop();
    });

    it('asks no peer while the list shows none of them, and asks each once the list does', async () => {
      // eslint-disable-next-line global-require
      const codec = require('../../ZelBack/src/services/utils/peerCodec');
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const listedAt = new Map();
      ({ AppSyncOrchestrator } = proxyquire('../../ZelBack/src/services/appMessaging/appSyncOrchestrator', {
        ...proxyquireMap,
        '../utils/peerCodec': codec,
        '../utils/nodeSigner': {
          nodeSigner: async () => ({
            version: 2,
            from: `${'0f'.repeat(32)}:3`,
            cert: Buffer.alloc(69, 9).toString('base64'),
            sign: async () => Buffer.alloc(65, 8).toString('base64'),
          }),
        },
        '../fluxCommunicationUtils': { collateralAt: async (key) => listedAt.get(key) ?? null },
      }));

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      for (const peer of peers) expect(peer.send.callCount, 'a peer the list does not show was asked').to.equal(0);

      peers.forEach((peer, i) => listedAt.set(peer.key, `${String(i + 1).padStart(2, '0').repeat(32)}:0`));
      peerEmitter.emit('peerConnected', peers[0].key, 99);
      await clock.tickAsync(0);

      for (const peer of peers) expect(peer.send.callCount, 'a peer was left marked asked by a pass that sent nothing').to.equal(5);
      await orchestrator.stop();
    });

    // The round's budget and the per-peer deadlines used to be kept in separate
    // places: the budget cleared the asked-marks and left the deadlines armed,
    // so a peer that was streaming perfectly went quiet only because this node
    // had stopped listening - and was then recorded as having stalled.
    it('ends a round without accusing a peer that was still delivering', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // One peer keeps sending right up to the budget, inside every stall window.
      for (let elapsed = 0; elapsed < SYNC_TIMEOUT_MS; elapsed += STALL_MS - 1000) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_PROGRESS, peers[0].key);
        // eslint-disable-next-line no-await-in-loop
        await clock.tickAsync(STALL_MS - 1000);
      }
      await clock.tickAsync(SYNC_TIMEOUT_MS);

      const accusations = logStub.warn.getCalls()
        .map((c) => String(c.args[0]))
        .filter((m) => m.includes(peers[0].key) && m.includes('stopped mid-answer'));
      expect(accusations, 'a peer delivering to the last second was blamed for stalling').to.deep.equal([]);
      // And its request is closed, so nothing arriving afterwards is taken as
      // an answer to a round that is over.
      expect(orchestrator.isSyncResponseWanted(peers[0]), 'a finished round still wanted answers').to.equal(false);
      await orchestrator.stop();
    });

    describe('the budget bounds waiting on peers, not this node\'s work', () => {
      async function askedPeers(count = 3) {
        const peers = makeEligiblePeers(count);
        getEligibleSyncPeersStub = sinon.stub().returns(peers);
        const orchestrator = makeOrchestrator();
        orchestrator.start(defaultBootContext);
        blockEmitter.emit('blocksProcessed', 2555000);
        await clock.tickAsync(0);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        return { orchestrator, peers };
      }
      const answer = (peerKey, types = ['apprunning', 'appinstalling', 'apperrors', 'apptemp', 'sessionrevocations']) => types
        .forEach((type) => appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, type, peerKey));

      it('lets queued work finish when it runs out, and credits it', async () => {
        const { orchestrator, peers } = await askedPeers();
        answer(peers[1].key);
        answer(peers[2].key);
        answer(peers[0].key, ['apptemp', 'appinstalling', 'apperrors', 'sessionrevocations']);
        await clock.tickAsync(0);
        peers.forEach((peer) => answer(peer.key, ['appinstructions']));
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_BUSY, peers[0].key);
        await clock.tickAsync(SYNC_TIMEOUT_MS + 1);

        expect(orchestrator.isSyncResponseWanted(peers[0]), 'the budget cut off work already here').to.equal(true);
        answer(peers[0].key, ['apprunning']);
        await clock.tickAsync(0);

        expect(logStub.info.getCalls().map((c) => String(c.args[0])).join()).to.include('All state syncs complete');
        await orchestrator.stop();
      });

      it('takes nothing new from a peer it is finishing, so a peer cannot hold the attempt open', async () => {
        const { orchestrator, peers } = await askedPeers();
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_BUSY, peers[0].key);
        await clock.tickAsync(SYNC_TIMEOUT_MS + 1);

        expect(orchestrator.isSyncArrivalWanted(peers[0]), 'a dripping peer outlived the budget').to.equal(false);
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_PROGRESS, peers[0].key);
        expect(orchestrator.isSyncResponseWanted(peers[0]), 'finished work left the request open').to.equal(false);
        await orchestrator.stop();
      });

      it('ends a request with no work when it runs out', async () => {
        const { orchestrator, peers } = await askedPeers();
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_PROGRESS, peers[1].key);
        await clock.tickAsync(SYNC_TIMEOUT_MS + 1);
        expect(orchestrator.isSyncResponseWanted(peers[1])).to.equal(false);
        await orchestrator.stop();
      });

      it('stops once enough peers have answered, with the hold still to check', async () => {
        let drained;
        proxyquireMap['./tempMessageHold'].drained = sinon.stub().returns(new Promise((resolve) => { drained = resolve; }));
        const { orchestrator, peers } = await askedPeers();
        peers.forEach((peer) => answer(peer.key));
        await clock.tickAsync(0);
        peers.forEach((peer) => answer(peer.key, ['appinstructions']));
        await clock.tickAsync(SYNC_TIMEOUT_MS * 2);

        const said = () => logStub.info.getCalls().map((c) => String(c.args[0])).join();
        expect(logStub.warn.getCalls().map((c) => String(c.args[0])).join(), 'the budget ended a sync already answered').to.not.include('Sync timeout');
        expect(said(), 'complete before what it brought was checked').to.not.include('All state syncs complete');
        expect(globalStateStub.syncStream('apptemp').ready, 'apptemp complete with messages unchecked').to.equal(false);

        drained();
        await clock.tickAsync(0);
        expect(said()).to.include('All state syncs complete');
        await orchestrator.stop();
      });
    });

    // THE BUDGET BOUNDS THE ATTEMPT, not one round of an open-ended series.
    // When it runs out the attempt is over: the block fallback is what carries
    // this node to readiness, and nobody is asked anything more. Without that,
    // "how long before it gives up" has no answer - a peer arriving an hour
    // later would open another round with its own budget.
    it('asks nobody for a listening stream once the budget has been spent, however many peers arrive', async () => {
      const peers = makeEligiblePeers(3);
      const untried = makePeer('10.9.9.1:16127');
      getEligibleSyncPeersStub = sinon.stub().callsFake(() => [...peers, untried]);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // Nobody answers, so the deadlines take everyone and the budget runs out.
      await clock.tickAsync(SYNC_TIMEOUT_MS + 1000);
      const all = () => [...peers, untried, joiner];
      const joiner = makePeer('10.9.9.2:16127');
      const before = new Map(all().map((p) => [p.key, p.send.callCount]));

      getEligibleSyncPeersStub.callsFake(() => all());
      peerEmitter.emit('peerConnected', joiner.key, 99);
      await clock.tickAsync(0);

      const askedSince = all().flatMap((p) => p.send.getCalls().slice(before.get(p.key)).map((call) => call.args[0][0]));
      expect(askedSince.filter((type) => type !== 0x24), 'the budget ran out and it went on asking for a listening stream').to.deep.equal([]);
      await orchestrator.stop();
    });

    // The session log has no listening to fall back on, so it goes on being asked
    // for, and only it, after the budget is spent.
    it('goes on asking for the session log after the budget is spent', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().callsFake(() => peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      completeAllTypes(3, ['apprunning', 'appinstalling', 'apperrors', 'apptemp']);
      await clock.tickAsync(SYNC_TIMEOUT_MS + 1000);
      expect(orchestrator.syncAttempt()).to.equal('budgetSpent');

      const joiner = makePeer('10.9.9.3:16127');
      const all = [...peers, joiner];
      const before = new Map(all.map((p) => [p.key, p.send.callCount]));
      getEligibleSyncPeersStub.callsFake(() => all);
      peerEmitter.emit('peerConnected', joiner.key, 98);
      await clock.tickAsync(0);

      const askedSince = all.flatMap((p) => p.send.getCalls().slice(before.get(p.key)).map((call) => call.args[0][0]));
      expect(askedSince, 'the session log was not asked for after the budget').to.include(0x24);
      expect(new Set(askedSince)).to.deep.equal(new Set([0x24]));
      await orchestrator.stop();
    });

    // A harness suite holds the attempt open at this checkpoint for as long as it
    // examines it, and learns from budgetSpent when an attempt has ended.
    describe('the budget checkpoint', () => {
      let release;
      let publish;

      beforeEach(() => {
        sinon.stub(fluxEventBus, 'checkpoint').callsFake(() => new Promise((resolve) => { release = resolve; }));
        publish = sinon.stub(fluxEventBus, 'publish');
      });

      const budgetSpent = () => publish.getCalls().filter((c) => c.args[0] === 'ephemeralSync:budgetSpent');

      it('keeps the attempt open while held, and ends it with budgetSpent when released', async () => {
        const peers = makeEligiblePeers(3);
        getEligibleSyncPeersStub = sinon.stub().callsFake(() => peers);
        const orchestrator = makeOrchestrator();
        orchestrator.start(defaultBootContext);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        await clock.tickAsync(SYNC_TIMEOUT_MS + 1000);
        sinon.assert.calledWith(fluxEventBus.checkpoint, fluxEventBus.Checkpoint.APPSYNC_BEFORE_BUDGET_SPENT);

        const joiner = makePeer('10.9.9.2:16127');
        getEligibleSyncPeersStub.callsFake(() => [...peers, joiner]);
        peerEmitter.emit('peerConnected', joiner.key, 99);
        await clock.tickAsync(0);
        expect(joiner.send.called, 'a peer that joined while the budget was held went unasked').to.equal(true);
        expect(budgetSpent()).to.have.lengthOf(0);

        release();
        await clock.tickAsync(0);
        expect(budgetSpent()).to.have.lengthOf(1);
        const late = makePeer('10.9.9.3:16127');
        getEligibleSyncPeersStub.callsFake(() => [...peers, joiner, late]);
        peerEmitter.emit('peerConnected', late.key, 99);
        await clock.tickAsync(0);
        expect(late.send.called, 'a peer that joined after the released budget was asked').to.equal(false);
        await orchestrator.stop();
      });

      it('does not end the attempt that follows a reset with a budget held across it', async () => {
        const peers = makeEligiblePeers(3);
        getEligibleSyncPeersStub = sinon.stub().callsFake(() => peers);
        const orchestrator = makeOrchestrator();
        orchestrator.start(defaultBootContext);
        blockEmitter.emit('blocksProcessed', 2555000);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        await clock.tickAsync(SYNC_TIMEOUT_MS + 1000);
        const heldBudget = release;

        peerEmitter.emit('peersBelowThreshold', 1);
        await clock.tickAsync(0);
        expect(orchestrator.state, 'fixture: losing the peer set did not reset the attempt').to.equal(STATES.DEGRADED);
        // One, so the pool has room left for the joiner below.
        const recovered = makeEligiblePeers(1);
        getEligibleSyncPeersStub.callsFake(() => recovered);
        peerEmitter.emit('peerThresholdReached', 12);
        await clock.tickAsync(0);
        expect(recovered.every((p) => p.send.called), 'fixture: no new attempt opened after the reset').to.equal(true);
        heldBudget();
        await clock.tickAsync(0);

        expect(budgetSpent(), 'the held budget ended the attempt opened after the reset').to.have.lengthOf(0);
        const joiner = makePeer('10.9.9.4:16127');
        getEligibleSyncPeersStub.callsFake(() => [...recovered, joiner]);
        peerEmitter.emit('peerConnected', joiner.key, 99);
        await clock.tickAsync(0);
        expect(joiner.send.called, 'the new attempt stopped asking').to.equal(true);
        await orchestrator.stop();
      });
    });

    // And a spent budget is not a permanent one. A guard that stops the asking
    // has to be shown to let it start again, or it cannot be told from a node
    // that has wedged itself.
    it('starts a fresh attempt when the sync genuinely restarts', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      await clock.tickAsync(SYNC_TIMEOUT_MS + 1000);
      const spent = peers.reduce((n, p) => n + p.send.callCount, 0);

      // Losing the peers and getting them back is a restart of the sync, not a
      // continuation of the attempt that ran out.
      peerEmitter.emit('peersBelowThreshold', 1);
      await clock.tickAsync(0);
      const recovered = makeEligiblePeers(3);
      getEligibleSyncPeersStub.returns(recovered);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      expect(recovered.reduce((n, p) => n + p.send.callCount, 0),
        'a sync that restarted never asked anyone').to.be.greaterThan(0);
      expect(spent, 'the first attempt never asked at all').to.be.greaterThan(0);
      await orchestrator.stop();
    });

    // A PEER GETS ONE TURN. Its socket dying in the middle of the attempt is
    // its answer to that attempt, and a peer that cannot hold a connection long
    // enough to reply is not one to spend a second of very few slots on. The
    // replacement arrives without a removal - the address never leaves the map
    // and the count does not move - so the connection ending is the only thing
    // that says so, and it is announced.
    it('does not ask a peer that reconnected, and wants nothing from the connection that went', async () => {
      const peers = makeEligiblePeers(3);
      const spare = makePeer('10.0.0.9:16127');
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      const oldConnection = peers[0];
      expect(orchestrator.isSyncResponseWanted(oldConnection)).to.equal(true);

      const reconnected = reconnectPeer(peers[0].key);
      getEligibleSyncPeersStub.returns([reconnected, peers[1], peers[2], spare]);
      await clock.tickAsync(0);

      expect(orchestrator.isSyncResponseWanted(oldConnection), 'a dead connection could still complete the sync').to.equal(false);
      expect(reconnected.send.called, 'a peer that dropped mid-attempt was asked again on its new connection').to.equal(false);
      expect(spare.send.callCount, 'the slot the dropped peer freed was never refilled').to.equal(5);
      await orchestrator.stop();
    });

    // Each stream's refusal ends that stream's request, and says so once.
    it('records one refusal for each stream a peer declines', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      for (const type of ['apprunning', 'appinstalling', 'apperrors', 'apptemp', 'sessionrevocations']) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, type, peers[0].key);
      }
      await clock.tickAsync(0);

      for (const type of ['apprunning', 'appinstalling', 'apperrors', 'apptemp', 'sessionrevocations']) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_REFUSED, type, peers[0].key);
      }
      await clock.tickAsync(0);

      const declines = logStub.info.getCalls()
        .map((c) => String(c.args[0]))
        .filter((m) => m.includes(peers[0].key) && m.includes('declined'));
      expect(declines, 'a stream declined twice was reported twice, or one was not reported').to.have.lengthOf(5);
      expect(new Set(declines).size).to.equal(5);
      await orchestrator.stop();
    });
  });

  // THE POOL IS SLOTS, AND EVERY SLOT HAS ITS OWN CLOCK.
  //
  // The design this replaced fired its requests and then waited on one deadline
  // for the whole batch, so it only ever re-examined anything when something
  // external happened to poke it - a peer joined, a peer declined. A peer that
  // simply never replied was invisible until the whole budget expired, and an
  // earlier attempt to fix that by starting a timer on the FIRST answer failed
  // on the case that matters most: if none of them answer, there is no first
  // answer and no timer.
  //
  // syncTimeoutMs is 120000 here, so the first-response deadline is 10s and the
  // stall deadline 30s.
  describe('a slot is held by one peer and has its own deadline', () => {
    const FIRST_RESPONSE_MS = 10000;
    const STALL_MS = 30000;

    const askThree = async (spares = 3) => {
      const peers = makeEligiblePeers(3);
      const extra = Array.from({ length: spares }, (_, i) => makePeer(`10.0.9.${i + 1}:16127`));
      getEligibleSyncPeersStub = sinon.stub().returns(peers);
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      for (const peer of peers) expect(peer.send.callCount).to.equal(5);

      // The manager offers every capable peer it holds, asked or not - which is
      // what it does in production now that no record of asking lives there.
      // Whether a peer is a candidate is decided by the orchestrator's own
      // request table, so a double that pre-filtered would hide that.
      getEligibleSyncPeersStub.callsFake(() => [
        ...peers.filter((p) => !removed.has(p.key)), ...extra,
      ]);
      return { orchestrator, peers, extra };
    };

    // The case the previous design could not see at all.
    it('replaces every peer when none of them ever says anything', async () => {
      const { peers, extra } = await askThree();

      await clock.tickAsync(FIRST_RESPONSE_MS + 1);

      expect(extra.filter((p) => p.send.called).length, 'silent peers were never replaced').to.equal(3);
      for (const peer of peers) expect(peer.send.callCount, 'a silent peer was asked twice').to.equal(5);
    });

    it('runs no clock against a peer while this node works through what it sent', async () => {
      const { orchestrator, peers } = await askThree(12);

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_BUSY, peers[0].key);
      await clock.tickAsync(STALL_MS * 3);

      expect(orchestrator.isSyncResponseWanted(peers[0]), 'an honest peer was blamed for this node\'s own work').to.equal(true);
    });

    it('restarts a peer\'s clock when that work ends, so a peer that then stops is replaced', async () => {
      const { orchestrator, peers } = await askThree(12);

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_BUSY, peers[0].key);
      await clock.tickAsync(STALL_MS * 3);
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_PROGRESS, peers[0].key);
      await clock.tickAsync(STALL_MS + 1);

      expect(orchestrator.isSyncResponseWanted(peers[0]), 'a stalled peer kept its slot').to.equal(false);
    });

    it('keeps a peer that is still sending, past the first-response deadline', async () => {
      const { peers, extra } = await askThree();

      // One batch is enough to prove it is working. A large answer arrives over
      // many of these and only the last one is a completion.
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_PROGRESS, peers[0].key);
      await clock.tickAsync(FIRST_RESPONSE_MS + 1);

      expect(extra.filter((p) => p.send.called).length, 'a peer mid-answer was replaced').to.equal(2);
    });

    it('replaces a peer that starts answering and then stops', async () => {
      const { orchestrator, peers } = await askThree(12);

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_PROGRESS, peers[0].key);
      await clock.tickAsync(FIRST_RESPONSE_MS + 1);
      const wantedAfterFirstWindow = orchestrator.isSyncResponseWanted(peers[0]);

      await clock.tickAsync(STALL_MS + 1);

      // Asserted on this peer's own record, not on how many spares were
      // consumed: the two that never spoke are replaced by spares that also
      // never speak, so a spare count reaches any number you like without this
      // peer's stall deadline ever firing. The record is also the fact the
      // response gate reads, so this is the difference that matters.
      expect(wantedAfterFirstWindow, 'a peer mid-answer was written off at the first-response deadline').to.equal(true);
      expect(orchestrator.isSyncResponseWanted(peers[0]), 'a peer that stopped mid-answer was never replaced').to.equal(false);
    });

    it('keeps a peer alive for as long as it keeps sending', async () => {
      const { orchestrator, peers } = await askThree(12);

      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_PROGRESS, peers[0].key);
      // Four stall windows of steady batches: total elapsed is well past any
      // whole-answer deadline, which is the point - a peer ninety percent
      // through a large transfer must not be abandoned for taking a while.
      // Asserted on the peer itself rather than on how many spares were used,
      // because the silent two are replaced by spares that also go silent.
      for (let i = 0; i < 4; i += 1) {
        await clock.tickAsync(STALL_MS - 1);
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_PROGRESS, peers[0].key);
      }
      await clock.tickAsync(1);

      expect(orchestrator.isSyncResponseWanted(peers[0]), 'a peer delivering steadily was written off').to.equal(true);
      expect(peers[0].send.callCount, 'a peer delivering steadily was asked again').to.equal(5);
    });

    // A closed socket is a fact. Waiting out a deadline for something already
    // known would spend the whole first-response window for nothing.
    it('frees a slot the moment the socket closes, without waiting for a deadline', async () => {
      const { extra } = await askThree();

      removePeer('10.0.0.1:16127');
      await clock.tickAsync(0);

      expect(extra.filter((p) => p.send.called).length, 'a closed socket did not free its slot at once').to.equal(1);
    });

    it('holds no slot for a peer that has answered in full', async () => {
      const { extra } = await askThree();

      for (const type of ['apprunning', 'appinstalling', 'apperrors', 'apptemp', 'sessionrevocations']) {
        appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, type, '10.0.0.1:16127');
      }
      await clock.tickAsync(FIRST_RESPONSE_MS + 1);

      // Its answer is in, so its deadline is gone with it - only the two that
      // never spoke are replaced, and the finished peer is not asked again.
      expect(extra.filter((p) => p.send.called).length, 'a finished peer was replaced or re-asked').to.equal(2);
    });

    it('fires no slot deadline after stop', async () => {
      const { orchestrator, extra } = await askThree();

      await orchestrator.stop();
      await clock.tickAsync(STALL_MS * 2);

      expect(extra.some((p) => p.send.called), 'a stopped orchestrator went on asking peers').to.equal(false);
    });
  });

  describe('state sync readiness', () => {
    it('should reach READY when all 3 sync types complete from 3 peers', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);


      // Start hash sync
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      // Send sync requests
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // Complete all syncs from 3 peers
      completeAllTypes(3);
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.READY);
    });

    it('should not reach READY when only 2 peers complete apprunning', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // Only 2 apprunning, but 3 of every other stream
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apprunning', '10.0.0.1:16127');
      appSyncEvents.emit(EVENTS.EPHEMERAL_SYNC_COMPLETE, 'apprunning', '10.0.0.2:16127');
      completeAllTypes(3, ['appinstalling', 'apperrors', 'apptemp']);
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.SYNCING);
    });

    it('should fall back to block count when no sync peers available', async () => {
      getEligibleSyncPeersStub = sinon.stub().returns([]);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      // After sync but before enough blocks, should still be SYNCING
      expect(orchestrator.state).to.equal(STATES.SYNCING);

      // Past the fallback's 250 blocks, so it reaches READY on the timer
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.READY);
    });

    it('should reset sync completions on degradation', async () => {
      const peers = makeEligiblePeers(3);
      getEligibleSyncPeersStub = sinon.stub().returns(peers);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);


      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);

      // Complete all syncs → READY
      completeAllTypes(3);
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.READY);

      // Degrade
      peerEmitter.emit('peersBelowThreshold', 3);
      expect(orchestrator.state).to.equal(STATES.DEGRADED);

      // Recovery — need fresh syncs, previous completions reset
      peerEmitter.emit('peerThresholdReached', 12);
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.RESYNCING);
    });
  });

  describe('a failed hash sync is retried', () => {
    const RETRY_MS = 10000;
    const MAX_RETRIES = 2;
    const failed = () => new Error('connection failed');
    const done = { resolved: 0, missing: 0, unreachable: 0 };

    function startSyncing() {
      const mod = loadWithConfig({ hashSyncRetryMs: RETRY_MS, hashSyncMaxRetries: MAX_RETRIES });
      const orchestrator = new mod.AppSyncOrchestrator({ blockEmitter, ...makePeerOptions() });
      orchestrator.onMessageCapabilityChange(true);
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      return orchestrator;
    }

    it('runs the sync again once hashSyncRetryMs has passed, and not before', async () => {
      syncMissingHashesStub.onFirstCall().rejects(failed());
      syncMissingHashesStub.onSecondCall().resolves(done);
      startSyncing();
      await clock.tickAsync(0);
      expect(syncMissingHashesStub.callCount, 'the first attempt').to.equal(1);
      expect(globalStateStub.appDatabase.ready, 'a failed attempt rebuilt the registry').to.not.equal(true);

      await clock.tickAsync(RETRY_MS - 1);
      expect(syncMissingHashesStub.callCount, 'retried before hashSyncRetryMs').to.equal(1);

      await clock.tickAsync(1);
      expect(syncMissingHashesStub.callCount, 'the retry').to.equal(2);
      expect(globalStateStub.appDatabase.ready, 'the retry that succeeded rebuilt the registry').to.equal(true);
    });

    it('makes hashSyncMaxRetries attempts in all', async () => {
      syncMissingHashesStub.rejects(failed());
      startSyncing();

      await clock.tickAsync(RETRY_MS * (MAX_RETRIES + 3));

      expect(syncMissingHashesStub.callCount).to.equal(MAX_RETRIES);
    });

    it('runs no retry scheduled before the node degraded', async () => {
      syncMissingHashesStub.onFirstCall().rejects(failed());
      const orchestrator = startSyncing();
      await clock.tickAsync(0);

      peerEmitter.emit('peersBelowThreshold', 0);
      expect(orchestrator.state, 'fixture: the node degraded').to.equal(STATES.DEGRADED);
      await clock.tickAsync(RETRY_MS * 3);

      expect(syncMissingHashesStub.callCount).to.equal(1);
    });

    it('counts attempts from one again once the node recovers', async () => {
      syncMissingHashesStub.rejects(failed());
      const orchestrator = startSyncing();
      await clock.tickAsync(RETRY_MS * (MAX_RETRIES + 1));
      expect(syncMissingHashesStub.callCount, 'fixture: every attempt was made').to.equal(MAX_RETRIES);

      peerEmitter.emit('peersBelowThreshold', 0);
      peersUp();
      await clock.tickAsync(0);
      expect(orchestrator.state, 'fixture: the node is resyncing').to.equal(STATES.RESYNCING);
      expect(syncMissingHashesStub.callCount, 'the sync on recovery').to.equal(MAX_RETRIES + 1);

      syncMissingHashesStub.resolves(done);
      await clock.tickAsync(RETRY_MS);
      expect(syncMissingHashesStub.callCount, 'the failed sync on recovery was retried').to.equal(MAX_RETRIES + 2);
      expect(globalStateStub.appDatabase.ready).to.equal(true);
    });
  });

  describe('hash sync recovery', () => {
    it('should fall back to block timer when hash sync retries exhausted', async () => {
      syncMissingHashesStub.rejects(new Error('persistent failure'));

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();


      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      // All 3 retries happen via timers — we can't wait for real timers in tests
      // But we can verify the block timer fallback works
      expect(orchestrator.state).to.equal(STATES.SYNCING);

      // Past the fallback's 250 blocks, so the block timer fires
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555001 + i);
      }
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.READY);
    });

    it('should reach READY via block timer when hash sync never completes', async () => {
      syncMissingHashesStub.rejects(new Error('failed'));

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();


      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      // Past the fallback's 250 blocks
      for (let i = 1; i <= 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      // Block timer should have triggered DB rebuild and readiness
      expect(orchestrator.state).to.equal(STATES.READY);
      expect(reindexStub.called).to.be.true;
    });

    it('should not get stuck when DB rebuild fails', async () => {
      reindexStub.rejects(new Error('reindex failed'));

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      // Hash sync succeeded but DB rebuild failed
      expect(syncMissingHashesStub.calledOnce).to.be.true;

      // Block timer should still allow readiness (will retry DB rebuild)
      for (let i = 1; i <= 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);
      // the burst arrives inside one hash retry, which the build waits out
      blockEmitter.emit('blocksProcessed', 2555261);
      await clock.tickAsync(0);

      // The block timer fallback tries rebuildDb again
      expect(reindexStub.callCount).to.be.greaterThan(1);
    });

    // A hash sync storing messages while the registry is unbuilt leaves their rows
    // to the build, which would miss any stored after it read the log.
    it('never runs the fallback\'s DB rebuild beside a hash sync', async () => {
      reindexStub.onFirstCall().rejects(new Error('reindex failed'));
      let finishRetry;
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      syncMissingHashesStub.callsFake(() => new Promise((resolve) => { finishRetry = resolve; }));
      hashesDueStub.resolves(true);
      blockEmitter.emit('blocksProcessed', 2555001);
      await clock.tickAsync(0);

      for (let i = 2; i <= 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);
      expect(finishRetry, 'no hash retry was under way, so nothing below was tested').to.be.a('function');
      expect(reindexStub.callCount, 'the DB rebuild ran beside a hash sync').to.equal(1);

      finishRetry({ resolved: 0, missing: 0, unreachable: 0 });
      await clock.tickAsync(0);
      blockEmitter.emit('blocksProcessed', 2555261);
      await clock.tickAsync(0);
      expect(reindexStub.callCount, 'the DB rebuild was not run once the hash sync ended').to.equal(2);
    });
  });

  // An operator asks for a check of every missing app message. It is queued, and
  // runs once nothing else holds the node.
  describe('a requested hash check', () => {
    it('runs at once when nothing holds the node', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      syncMissingHashesStub.resetHistory();

      appSyncEvents.emit(EVENTS.HASH_CHECK_REQUESTED);
      await clock.tickAsync(0);

      sinon.assert.calledOnce(syncMissingHashesStub);
      expect(syncMissingHashesStub.firstCall.args[0].force).to.equal(true);
    });

    it('waits for a hash sync under way, then runs on a later block', async () => {
      let finishSync;
      syncMissingHashesStub.callsFake(() => new Promise((resolve) => { finishSync = resolve; }));
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(finishSync, 'no hash sync was under way, so nothing below was tested').to.be.a('function');

      appSyncEvents.emit(EVENTS.HASH_CHECK_REQUESTED);
      await clock.tickAsync(0);
      expect(syncMissingHashesStub.getCalls().filter((c) => c.args[0].force), 'the check ran beside a hash sync').to.have.length(0);

      syncMissingHashesStub.resolves({ resolved: 0, missing: 0, unreachable: 0 });
      finishSync({ resolved: 0, missing: 0, unreachable: 0 });
      await clock.tickAsync(0);
      blockEmitter.emit('blocksProcessed', 2555001);
      await clock.tickAsync(0);

      expect(syncMissingHashesStub.getCalls().filter((c) => c.args[0].force), 'the queued check never ran').to.have.length(1);
    });
  });

  describe('appDatabase on fallback paths', () => {
    it('should open appDatabase after block timer fallback when hash sync fails', async () => {
      syncMissingHashesStub.rejects(new Error('failed'));

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      for (let i = 1; i <= 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.READY);
      expect(globalStateStub.appDatabase.ready).to.be.true;
    });

    it('should open appDatabase when too few sync peers and block timer fires', async () => {
      getEligibleSyncPeersStub = sinon.stub().returns([]);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      for (let i = 1; i <= 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.READY);
      expect(globalStateStub.appDatabase.ready).to.be.true;
    });

    it('should leave appDatabase closed when rebuildDb throws on fallback path', async () => {
      syncMissingHashesStub.rejects(new Error('failed'));
      reindexStub.rejects(new Error('reindex failed'));

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      for (let i = 1; i <= 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      expect(globalStateStub.appDatabase.ready).to.be.false;
      expect(orchestrator.state).to.not.equal(STATES.READY);
    });
  });

  describe('hash retry scheduling', () => {
    // Started, its first hash sync done at block 2555000.
    const synced = async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      expect(syncMissingHashesStub.callCount, 'fixture: the first hash sync').to.equal(1);
      return orchestrator;
    };
    const block = async (height) => {
      blockEmitter.emit('blocksProcessed', height);
      await clock.tickAsync(0);
    };

    it('asks at every block whether a message is due, and looks for none while none is', async () => {
      await synced();
      await block(2555001);
      await block(2555002);

      expect(hashesDueStub.args).to.deep.equal([[2555001], [2555002]]);
      expect(syncMissingHashesStub.callCount).to.equal(1);
    });

    it('looks for the messages due at a block', async () => {
      await synced();
      hashesDueStub.withArgs(2555007).resolves(true);
      for (let height = 2555001; height <= 2555008; height += 1) await block(height); // eslint-disable-line no-await-in-loop

      expect(syncMissingHashesStub.callCount).to.equal(2);
      expect(syncMissingHashesStub.secondCall.args[0]).to.deep.equal({ currentHeight: 2555007 });
    });

    // A message that goes missing while a search runs is found by the first block after it ends.
    it('looks again at the first block after a search for what fell due while it ran', async () => {
      await synced();
      let finish;
      hashesDueStub.resolves(true);
      syncMissingHashesStub.onSecondCall().returns(new Promise((resolve) => { finish = resolve; }));
      await block(2555001);
      await block(2555002);
      await block(2555003);
      expect(syncMissingHashesStub.callCount, 'a second search ran beside the first').to.equal(2);

      finish({ resolved: 0, missing: 1, unreachable: 0 });
      await clock.tickAsync(0);
      await block(2555004);

      expect(syncMissingHashesStub.callCount).to.equal(3);
      expect(syncMissingHashesStub.thirdCall.args[0]).to.deep.equal({ currentHeight: 2555004 });
    });

    it('looks at the block after the first hash sync for what fell due while it ran', async () => {
      let finish;
      syncMissingHashesStub.onFirstCall().returns(new Promise((resolve) => { finish = resolve; }));
      await synced();
      hashesDueStub.resolves(true);
      await block(2555001);
      expect(syncMissingHashesStub.callCount, 'a second search ran beside the first').to.equal(1);

      finish({ resolved: 0, missing: 0, unreachable: 0 });
      await clock.tickAsync(0);
      await block(2555002);

      expect(syncMissingHashesStub.callCount).to.equal(2);
    });

    it('starts one search when two blocks ask before either is answered', async () => {
      await synced();
      const answers = [];
      hashesDueStub.callsFake(() => new Promise((resolve) => { answers.push(resolve); }));
      syncMissingHashesStub.onSecondCall().returns(new Promise(() => {}));
      blockEmitter.emit('blocksProcessed', 2555001);
      blockEmitter.emit('blocksProcessed', 2555002);
      await clock.tickAsync(0);
      answers.forEach((answer) => answer(true));
      await clock.tickAsync(0);

      expect(answers).to.have.length(2);
      expect(syncMissingHashesStub.callCount).to.equal(2);
    });

    it('asks again at the next block when a search, or the asking, fails', async () => {
      await synced();
      hashesDueStub.onFirstCall().rejects(new Error('no database'));
      hashesDueStub.resolves(true);
      syncMissingHashesStub.onSecondCall().rejects(new Error('no database'));
      await block(2555001);
      expect(syncMissingHashesStub.callCount, 'searched without knowing anything is due').to.equal(1);
      await block(2555002);
      await block(2555003);

      expect(syncMissingHashesStub.callCount).to.equal(3);
    });

    // A retry's messages reach the registry as they are stored (appHashSyncService), so
    // the registry is rebuilt in full only on the way to ready.
    it('does not rebuild globalAppsInformation after a retry, whatever it resolved', async () => {
      await synced();
      const afterInitialSync = reindexStub.callCount;
      hashesDueStub.resolves(true);
      syncMissingHashesStub.onThirdCall().resolves({ resolved: 2, missing: 0, unreachable: 0 });
      await block(2555001);
      await block(2555002);

      expect(syncMissingHashesStub.callCount, 'the retry that resolved messages never ran').to.equal(3);
      expect(reindexStub.callCount).to.equal(afterInitialSync);
    });

    it('goes on looking at each block after the initial sync gives up', async () => {
      syncMissingHashesStub.rejects(new Error('persistent failure'));
      hashesDueStub.resolves(true);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      await block(2555000);
      await clock.tickAsync(300000);
      await block(2555001);
      expect(syncMissingHashesStub.callCount, 'a retry beside the initial sync\'s own').to.equal(2);
      await clock.tickAsync(300000);
      expect(syncMissingHashesStub.callCount).to.equal(3);
      expect(logStub.warn.calledWith(sinon.match('Hash sync retries exhausted'))).to.be.true;

      syncMissingHashesStub.resolves({ resolved: 1, missing: 0, unreachable: 0 });
      await block(2555002);
      expect(syncMissingHashesStub.callCount).to.equal(4);
    });
  });

  describe('version upgrade reset', () => {
    it('should call resetHashSyncForUpgrade with block height on version change', async () => {
      dbHelperStub.findOneInDatabase.resolves(null);

      const orchestrator = makeOrchestrator({ fluxVersion: '8.12.0' });
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      expect(resetHashSyncForUpgradeStub.calledOnce).to.be.true;
      expect(resetHashSyncForUpgradeStub.firstCall.args[0]).to.equal(2555000);
      expect(logStub.info.calledWith(sinon.match(/Version upgrade to 8\.12\.0/))).to.be.true;
    });

    it('should skip reset when version matches marker', async () => {
      dbHelperStub.findOneInDatabase.resolves({ _id: 'hashSyncVersion', version: '8.12.0' });

      const orchestrator = makeOrchestrator({ fluxVersion: '8.12.0' });
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      expect(resetHashSyncForUpgradeStub.called).to.be.false;
    });

    it('should write version marker after hash sync completes', async () => {
      dbHelperStub.findOneInDatabase.resolves(null);

      const orchestrator = makeOrchestrator({ fluxVersion: '8.12.0' });
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      const versionCall = findOneAndUpdateStub.getCalls().find(
        (c) => c.args[2]?._id === 'hashSyncVersion',
      );
      expect(versionCall).to.not.be.undefined;
      expect(versionCall.args[3]).to.deep.equal({ $set: { version: '8.12.0' } });
    });

    it('writes no version marker while the reset fails, and runs the reset again on the next hash retry', async () => {
      dbHelperStub.findOneInDatabase.resolves(null);
      resetHashSyncForUpgradeStub.onFirstCall().rejects(new Error('db down'));
      const versionWrites = () => findOneAndUpdateStub.getCalls().filter((c) => c.args[2]?._id === 'hashSyncVersion');

      const orchestrator = makeOrchestrator({ fluxVersion: '8.12.0' });
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      expect(syncMissingHashesStub.calledOnce).to.be.true;
      expect(versionWrites()).to.have.length(0);

      blockEmitter.emit('blocksProcessed', 2555100);
      await clock.tickAsync(0);

      expect(resetHashSyncForUpgradeStub.calledTwice).to.be.true;
      expect(versionWrites()).to.have.length(1);
    });

    it('should skip version check when fluxVersion not provided', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);

      expect(resetHashSyncForUpgradeStub.called).to.be.false;
      const versionCall = findOneAndUpdateStub.getCalls().find(
        (c) => c.args[2]?._id === 'hashSyncVersion',
      );
      expect(versionCall).to.be.undefined;
    });
  });

  describe('stop', () => {
    it('should remove all listeners and clear intervals', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      await orchestrator.stop();
      expect(blockEmitter.listenerCount('blocksProcessed')).to.equal(0);
      expect(blockEmitter.listenerCount('hashesChanged')).to.equal(0);
      expect(peerEmitter.listenerCount('peerThresholdReached')).to.equal(0);
      expect(peerEmitter.listenerCount('peersBelowThreshold')).to.equal(0);
      expect(peerEmitter.listenerCount('peerConnected')).to.equal(0);
    });

    it('should clear heartbeat interval on stop', async () => {
      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      await orchestrator.stop();
      // No error thrown, interval cleaned up
    });
  });

  describe('readBootContext', () => {
    it('should detect machine reboot when boot_id differs', async () => {
      dbHelperStub.findOneInDatabase.resolves({
        lastAlive: Date.now() - 60000,
        machineBootId: 'old-boot-id',
        shutdownReason: 'sigterm',
      });

      const ctx = await AppSyncOrchestrator.readBootContext();

      expect(ctx.machineRebooted).to.be.true;
      expect(ctx.cleanShutdown).to.be.true;
      expect(ctx.firstBoot).to.be.false;
      expect(ctx.currentBootId).to.equal('test-boot-id-12345');
    });

    it('should detect FluxOS-only restart when boot_id matches', async () => {
      dbHelperStub.findOneInDatabase.resolves({
        lastAlive: Date.now() - 5000,
        machineBootId: 'test-boot-id-12345',
        shutdownReason: 'sigterm',
      });

      const ctx = await AppSyncOrchestrator.readBootContext();

      expect(ctx.machineRebooted).to.be.false;
      expect(ctx.cleanShutdown).to.be.true;
    });

    it('should detect first boot when no heartbeat exists', async () => {
      dbHelperStub.findOneInDatabase.resolves(null);

      const ctx = await AppSyncOrchestrator.readBootContext();

      expect(ctx.firstBoot).to.be.true;
      expect(ctx.machineRebooted).to.be.true;
      expect(ctx.downtimeMs).to.equal(Infinity);
    });

    it('should detect unclean shutdown when shutdownReason is absent', async () => {
      dbHelperStub.findOneInDatabase.resolves({
        lastAlive: Date.now() - 120000,
        machineBootId: 'old-boot-id',
      });

      const ctx = await AppSyncOrchestrator.readBootContext();

      expect(ctx.cleanShutdown).to.be.false;
      expect(ctx.machineRebooted).to.be.true;
    });

    it('should compute downtime from lastAlive', async () => {
      const fiveMinAgo = Date.now() - 300000;
      dbHelperStub.findOneInDatabase.resolves({
        lastAlive: fiveMinAgo,
        machineBootId: 'old-boot-id',
      });

      const ctx = await AppSyncOrchestrator.readBootContext();

      expect(ctx.downtimeMs).to.be.within(299000, 301000);
    });

    it('reports an unread context as unreadable, neither a first boot nor a long absence', async () => {
      dbHelperStub.findOneInDatabase.rejects(new Error('DB down'));

      const ctx = await AppSyncOrchestrator.readBootContext();

      expect(ctx.unreadable).to.be.true;
      expect(ctx.firstBoot).to.be.false;
      expect(ctx.downtimeMs, 'an unknown downtime read as expired removes every app').to.equal(null);
      expect(ctx.cleanShutdown).to.be.false;
    });
  });

  describe('writeShutdownReason', () => {
    it('writes the shutdown reason to the heartbeat doc on the quick client', async () => {
      await AppSyncOrchestrator.writeShutdownReason('sigterm');

      const call = findOneAndUpdateStub.getCalls().find(
        (c) => c.args[2]?._id === 'heartbeat',
      );
      expect(call).to.not.be.undefined;
      expect(call.args[0].client, 'a stalled database would hold the shutdown for the main client\'s limit').to.equal('quick');
      expect(call.args[3]).to.deep.equal({ $set: { shutdownReason: 'sigterm' } });
    });

    it('should not throw on error', async () => {
      findOneAndUpdateStub.rejects(new Error('DB down'));
      await AppSyncOrchestrator.writeShutdownReason('sigterm');
      expect(logStub.error.calledWithMatch(/Failed to write shutdown reason/)).to.be.true;
    });
  });

  describe('heartbeat', () => {
    it('should write heartbeat immediately on start', async () => {
      const orchestrator = makeOrchestrator();
      await orchestrator.start(defaultBootContext);

      const heartbeatCall = findOneAndUpdateStub.getCalls().find(
        (c) => c.args[2]?._id === 'heartbeat' && c.args[3]?.$set && 'lastAlive' in c.args[3].$set,
      );
      expect(heartbeatCall).to.not.be.undefined;
      expect(heartbeatCall.args[3].$set.machineBootId).to.equal('test-boot-id-12345');
      await orchestrator.stop();
    });

    it('clears the previous shutdown reason with each heartbeat until one lands', async () => {
      const heartbeats = () => findOneAndUpdateStub.getCalls()
        .filter((c) => c.args[2]?._id === 'heartbeat' && c.args[3]?.$set && 'lastAlive' in c.args[3].$set);
      findOneAndUpdateStub.onFirstCall().rejects(new Error('connection timed out'));
      const orchestrator = makeOrchestrator();
      await orchestrator.start(defaultBootContext);
      // tests/unit/globalconfig: system.heartbeatIntervalMs
      await clock.tickAsync(30000);
      await clock.tickAsync(30000);

      const [failed, landed, after] = heartbeats();
      expect(failed.args[3].$unset, 'the first heartbeat carries the clear').to.deep.equal({ shutdownReason: '' });
      expect(landed.args[3].$unset, 'a failed clear is carried by the next heartbeat').to.deep.equal({ shutdownReason: '' });
      expect(after.args[3].$unset, 'cleared once it landed, never again').to.equal(undefined);
      await orchestrator.stop();
    });

    it('should store boot context and expose via getter', async () => {
      const orchestrator = makeOrchestrator();
      await orchestrator.start(defaultBootContext);

      expect(orchestrator.bootContext).to.deep.equal(defaultBootContext);
      await orchestrator.stop();
    });
  });

  describe('message capability changes', () => {
    function makeUncapableOrchestrator(overrides = {}) {
      return new AppSyncOrchestrator({ blockEmitter, ...makePeerOptions(), ...overrides });
    }

    it('should not reach READY without message capability', async () => {
      const orchestrator = makeUncapableOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      expect(orchestrator.state).to.equal(STATES.SYNCING);
    });

    it('should reach READY when capability gained after other conditions met', async () => {
      const orchestrator = makeUncapableOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();

      // Explorer syncs but hash sync deferred (no capability)
      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.SYNCING);

      // Capability gained — triggers deferred sync + readiness
      orchestrator.onMessageCapabilityChange(true);
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.READY);
    });

    it('should emit READINESS_LOST when capability lost while READY', async () => {
      const spy = sinon.spy();
      appSyncEvents.on(EVENTS.READINESS_LOST, spy);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.READY);

      orchestrator.onMessageCapabilityChange(false);
      expect(orchestrator.state).to.equal(STATES.SYNCING);
      expect(spy.calledOnce).to.be.true;
    });

    it('should emit SPAWNER_READY when capability regained', async () => {
      const readySpy = sinon.spy();
      const lostSpy = sinon.spy();
      appSyncEvents.on(EVENTS.SPAWNER_READY, readySpy);
      appSyncEvents.on(EVENTS.READINESS_LOST, lostSpy);

      const orchestrator = makeOrchestrator();
      orchestrator.start(defaultBootContext);
      peersUp();


      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.READY);
      expect(readySpy.calledOnce).to.be.true;

      orchestrator.onMessageCapabilityChange(false);
      expect(lostSpy.calledOnce).to.be.true;

      orchestrator.onMessageCapabilityChange(true);
      await clock.tickAsync(0);
      expect(orchestrator.state).to.equal(STATES.READY);
      expect(readySpy.calledTwice).to.be.true;
    });

    it('should be a no-op when same value set twice', async () => {
      const orchestrator = makeUncapableOrchestrator();
      orchestrator.start(defaultBootContext);
      orchestrator.onMessageCapabilityChange(false);
      orchestrator.onMessageCapabilityChange(false);

      expect(logStub.info.calledWith('AppSyncOrchestrator - Message capability lost')).to.be.false;
    });

    it('should not produce log spam from block events when not confirmed', async () => {
      const orchestrator = makeUncapableOrchestrator();
      orchestrator.start(defaultBootContext);

      blockEmitter.emit('blocksProcessed', 2555000);
      await clock.tickAsync(0);
      for (let i = 0; i < 260; i += 1) {
        blockEmitter.emit('blocksProcessed', 2555000 + i);
      }
      await clock.tickAsync(0);

      const notConfirmedLogs = logStub.info.getCalls().filter(
        (c) => typeof c.args[0] === 'string' && c.args[0].includes('not confirmed'),
      );
      expect(notConfirmedLogs).to.have.lengthOf(0);
    });
  });
});
