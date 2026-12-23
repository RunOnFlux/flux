const { expect } = require('chai');
const { specHash } = require('./fixtures/specHash');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();

describe('peerNotification tests', () => {
  let peerNotification;
  let logStub;
  let enqueueAllStub;
  let waitForBootAppsDecidedStub;
  let announcedStub;
  let storeAppRunningMessageStub;
  let storeAppStateEventStub;
  let signBroadcastStub;
  let sendToAllStub;
  let nodeSignerStub;
  let installedAppsStub;
  // A fresh copy of globalState per test, handed to the module under test as
  // its own stub, so a mark set here and the one the module resolves are the
  // same object.
  let departingApps;
  let unconfirmedApps;
  let appDatabase;
  let announceCycle;
  let findOneInDatabaseStub;
  let placementsOfStub;
  let instructionReportStub;
  let waitForBackfillStub;
  let waitForLocalSocketAddressStub;
  let getKnownLocalSocketAddressStub;
  let capabilityChanged;
  let listUpdated;
  let ownMoveChanged;
  let announceKeptRemovalsStub;
  let canSendMessagesStub;
  let switchesInProgressStub;

  // One stub map, so a test that needs a different interval, expiry or cycle
  // length states only that difference instead of restating sixty lines.
  const loadPeerNotification = (opts = {}) => proxyquire('../../ZelBack/src/services/appMessaging/peerNotification', {
    config: {
      database: {
        appslocal: {
          collections: { appsInformation: 'localAppsInformation' },
          database: 'localapps',
        },
        appsglobal: {
          database: 'globalapps',
          collections: { appsLocations: 'appsLocations' },
        },
      },
      fluxapps: {},
    },
    '../dbHelper': {
      databaseConnection: sinon.stub().returns({ db: sinon.stub().returns({}) }),
      findOneInDatabase: findOneInDatabaseStub,
      findInDatabase: sinon.stub().resolves([]),
      updateOneInDatabase: sinon.stub().resolves(),
    },
    '../dockerService': {
      appDockerStart: sinon.stub().resolves(),
      getDockerContainerOnly: sinon.stub().resolves(null),
    },
    '../serviceHelper': {
      delay: sinon.stub().resolves(),
      ensureString: sinon.stub().returnsArg(0),
    },
    '../generalService': {
      isNodeStatusConfirmed: sinon.stub().resolves(true),
      nodeTier: sinon.stub().resolves('cumulus'),
    },
    '../fluxNetworkHelper': {
      waitForLocalSocketAddress: waitForLocalSocketAddressStub,
      getKnownLocalSocketAddress: getKnownLocalSocketAddressStub,
      addressSettled: { onChange: (listener) => { ownMoveChanged = (underway) => listener(!underway); } },
    },
    '../geolocationService': {
      isStaticIP: sinon.stub().returns(true),
    },
    '../fluxCommunicationMessagesSender': {
      broadcastMessageToOutgoing: sinon.stub().resolves(),
      broadcastMessageToIncoming: sinon.stub().resolves(),
      signBroadcast: signBroadcastStub,
      sendToAll: sendToAllStub,
    },
    './messageStore': {
      storeAppRunningMessage: storeAppRunningMessageStub,
      storeAppStateEvent: storeAppStateEventStub,
      APP_STATE_EVENT_TYPES: { APPRUNNING: 'apprunning' },
    },
    '../appDatabase/registryManager': {
      getApplicationGlobalSpecifications: sinon.stub().resolves(null),
    },
    '../appManagement/appInspector': {
      startAppMonitoring: sinon.stub(),
      stopAppMonitoring: sinon.stub(),
    },
    '../appLifecycle/appUninstaller': {
      removeAppLocally: sinon.stub().resolves(),
      announceKeptRemovals: announceKeptRemovalsStub,
    },
    '../appLifecycle/appInstaller': {
      installApplicationHard: sinon.stub().resolves(),
    },
    '../appMonitoring/appReconciler': {
      enqueueAll: enqueueAllStub,
    },
    '../appLifecycle/ownLocationLapse': { announced: announcedStub },
    '../appQuery/appQueryService': {
      installedApps: opts.installedApps ?? installedAppsStub,
      decryptEnterpriseApps: sinon.stub().callsFake(async (apps) => ({ readable: apps, unreadable: [], inPlace: apps })),
    },
    '../appTamperingDetectionService': {
      recordEvent: sinon.stub().resolves(),
      isNetworkMissingError: sinon.stub().returns(false),
    },
    '../utils/appConstants': {
      localAppsInformation: 'localAppsInformation',
      // The announcement schedules on this, so a suite that leaves it undefined
      // schedules on NaN and re-fires forever.
      ANNOUNCE_INTERVAL_MS: opts.announceIntervalMs ?? 3600000,
      RUNNING_EXPIRY_MS: opts.runningExpiryMs ?? 7500 * 1000,
    },
    '../nodeConfirmationService': {
      canSendMessages: canSendMessagesStub,
      heard: { onChange: (listener) => { capabilityChanged = listener; } },
    },
    '../networkStateService': { onUpdated: (listener) => { listUpdated = listener; } },
    '../utils/globalState': {
      departingApps,
      unconfirmedApps,
      announceCycle,
      runningAppsCache: new Set(),
      waitForBootAppsDecided: waitForBootAppsDecidedStub,
      appDatabase,
    },
    '../utils/nodeSigner': { nodeSigner: nodeSignerStub },
    '../appManagement/appPlacements': { placementsOf: placementsOfStub, waitForBackfill: waitForBackfillStub },
    '../appManagement/appsRuntimeState': { switchesInProgress: switchesInProgressStub },
    '../appInstructions/instructionReport': { instructionReport: (...args) => instructionReportStub(...args) },
    '../../lib/log': logStub,
  });

  beforeEach(() => {
    switchesInProgressStub = sinon.stub().resolves(new Map());
    logStub = {
      error: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
    };

    findOneInDatabaseStub = sinon.stub().resolves(null);
    // every installed app has a record unless a test says otherwise
    placementsOfStub = sinon.stub().callsFake(async (names) => new Map(names.map((name) => [name, new Date('2026-09-01T00:00:00.000Z')])));
    enqueueAllStub = sinon.stub().resolves();
    waitForBootAppsDecidedStub = sinon.stub().resolves();
    announcedStub = sinon.stub();
    instructionReportStub = sinon.stub().resolves({});
    waitForBackfillStub = sinon.stub().resolves();
    waitForLocalSocketAddressStub = sinon.stub().resolves('192.168.1.1:16127');
    getKnownLocalSocketAddressStub = sinon.stub().returns('192.168.1.1:16127');
    storeAppRunningMessageStub = sinon.stub().resolves();
    storeAppStateEventStub = sinon.stub().resolves();
    announceKeptRemovalsStub = sinon.stub().resolves();
    canSendMessagesStub = sinon.stub().returns(true);
    signBroadcastStub = sinon.stub().resolves({ serialised: 'serialised', message: 'signed' });
    sendToAllStub = sinon.stub().resolves();
    nodeSignerStub = sinon.stub().resolves({ pubKey: '04', sign: () => 'sig' });
    installedAppsStub = sinon.stub().resolves({
      status: 'success',
      data: [{ name: 'app1', hash: specHash('app1hash'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] }],
    });
    // The REAL departing tracker, taken fresh per test rather than
    // reimplemented here: a fake that counts differently from the module would
    // pass this suite over the defect the counting exists to prevent.
    // proxyquire restores the require cache after loading, so the fresh copy is
    // this suite's alone - evicting the entry instead would hand another object
    // to every module loaded after it, and globalState is a singleton whose
    // flags decide whether an operation may start at all.
    let localDatabase;
    ({
      departingApps, unconfirmedApps, announceCycle, appDatabase, localDatabase,
    } = proxyquire('../../ZelBack/src/services/utils/globalState', {}));
    // A node whose app database is current, unless a test says otherwise.
    localDatabase.open('test');
    appDatabase.open('test');

    peerNotification = loadPeerNotification();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('checkAndNotifyPeersOfRunningApps', () => {
    it('sends the removals it kept, given the apps installed here and its address now', async () => {
      await peerNotification.checkAndNotifyPeersOfRunningApps();

      sinon.assert.calledOnceWithExactly(announceKeptRemovalsStub, new Set(['app1']), getKnownLocalSocketAddressStub());
    });

    it('should be exported as a function', () => {
      expect(peerNotification.checkAndNotifyPeersOfRunningApps).to.be.a('function');
    });

    it('triggers the hourly reconciler sweep', async () => {
      await peerNotification.checkAndNotifyPeersOfRunningApps();
      expect(enqueueAllStub.calledOnceWith('hourly')).to.be.true;
    });

    it('broadcasts a compose app whose components are all running', async () => {
      await peerNotification.checkAndNotifyPeersOfRunningApps();
      expect(storeAppRunningMessageStub.calledOnce).to.be.true;
      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.type).to.equal('fluxapprunning');
      expect(message.ip).to.equal('192.168.1.1:16127');
      expect(message.apps.map((a) => a.name)).to.deep.equal(['app1']);
      expect(storeAppStateEventStub.calledOnce, 'the announcement is recorded in the event log').to.be.true;
    });

    // A peer that links while the announcement is being sent asks this node for its
    // state at once, and is answered from the event log.
    it('records the signed announcement in the event log before it sends it', async () => {
      await peerNotification.checkAndNotifyPeersOfRunningApps();

      sinon.assert.calledOnceWithExactly(storeAppStateEventStub, sinon.match.any, { signedBroadcast: 'signed' });
      sinon.assert.calledOnceWithExactly(sendToAllStub, 'serialised');
      sinon.assert.callOrder(signBroadcastStub, storeAppStateEventStub, sendToAllStub);
    });

    // The announcement is one fact recorded twice - the location table and the
    // event log peers sync from - and sent once. A node that cannot sign as
    // itself sends nothing a peer would accept, so it records nothing either:
    // its own view of where it runs is the network's view.
    it('records nothing and announces nothing when this node cannot sign as itself', async () => {
      nodeSignerStub.resolves(null);

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      expect(storeAppRunningMessageStub.called, 'wrote its own location').to.be.false;
      expect(sendToAllStub.called, 'sent an announcement').to.be.false;
      expect(storeAppStateEventStub.called, 'wrote the event log').to.be.false;
      expect(logStub.warn.calledWith(sinon.match('cannot sign'))).to.be.true;
    });

    // The message says which apps this node holds, which is what the spawner
    // counts against an app's instance target. Announcing only what was running
    // meant a component that could never start silenced the node, the app never
    // reached its target, and it was placed again on node after node.
    it('announces an app whose component is stopped - the message is a claim, not a health report', async () => {
      installedAppsStub.resolves({
        status: 'success',
        data: [
          { name: 'app1', hash: specHash('app1hash'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] },
          { name: 'app2', hash: specHash('app2hash'), version: 4, compose: [{ name: 'c2', containerData: '/data' }] },
        ],
      });
      // only app1's container is running
      await peerNotification.checkAndNotifyPeersOfRunningApps();
      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => a.name).sort()).to.deep.equal(['app1', 'app2']);
    });

    // A removal tells the network the app is gone, and the app stays installed
    // until that removal finishes. An announcement built in between names an app
    // the node has given up, and because peers apply the two messages in arrival
    // order it re-creates the location row the removal had just cleared.
    it('does not announce an app whose removal it has broadcast', async () => {
      installedAppsStub.resolves({
        status: 'success',
        data: [
          { name: 'app1', hash: specHash('app1hash'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] },
          { name: 'app2', hash: specHash('app2hash'), version: 4, compose: [{ name: 'c2', containerData: '/data' }] },
        ],
      });
      departingApps.enter('app2');

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(
        message.apps.map((a) => a.name),
        'the departing app is excluded and the rest still announced',
      ).to.deep.equal(['app1']);
    });

    // The claim returns on its own: the mark lives only for the removal, so a
    // removal that fails leaves the app announced rather than silently unplaced.
    it('announces the app again once the removal has finished', async () => {
      departingApps.enter('app1');
      await peerNotification.checkAndNotifyPeersOfRunningApps();
      expect(storeAppRunningMessageStub.called, 'announced while departing').to.be.false;

      departingApps.leave('app1');
      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => a.name)).to.deep.equal(['app1']);
    });

    // Boot holds an app whose location record it could not read. Naming it would
    // renew a record that may have expired, and the boot check would then read the
    // renewed record as valid and start the app beside the one placed elsewhere.
    it('does not announce an app boot has not yet confirmed it holds', async () => {
      installedAppsStub.resolves({
        status: 'success',
        data: [
          { name: 'app1', hash: specHash('app1hash'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] },
          { name: 'app2', hash: specHash('app2hash'), version: 4, compose: [{ name: 'c2', containerData: '/data' }] },
        ],
      });
      unconfirmedApps.set('app2', Symbol('app2'));

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(
        message.apps.map((a) => a.name),
        'the unconfirmed app is excluded and the rest still announced',
      ).to.deep.equal(['app1']);
    });

    it('announces the app again once boot has confirmed it', async () => {
      unconfirmedApps.set('app1', Symbol('app1'));
      await peerNotification.checkAndNotifyPeersOfRunningApps();
      expect(storeAppRunningMessageStub.called, 'announced while unconfirmed').to.be.false;

      unconfirmedApps.delete('app1');
      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => a.name)).to.deep.equal(['app1']);
    });

    it('announces nothing when every installed app is departing', async () => {
      departingApps.enter('app1');

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      expect(storeAppRunningMessageStub.called, 'wrote its own location').to.be.false;
      expect(sendToAllStub.called, 'sent an announcement').to.be.false;
    });

    it('announces an app with no container running at all', async () => {
      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(
        message.apps.map((a) => a.name),
        'an installed app keeps its claim while its containers are down',
      ).to.deep.equal(['app1']);
    });

    // An app's name and hash sit outside the enterprise envelope, so a spec this
    // node cannot decrypt still states its claim. Dropping it would cost the node
    // that app's row and have the network place the app somewhere else.
    it('announces an enterprise app whose spec cannot be decrypted', async () => {
      installedAppsStub.resolves({
        status: 'success',
        data: [
          { name: 'app1', hash: specHash('app1hash'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] },
          { name: 'sealed', version: 8, enterprise: 'encrypted-blob', compose: [], hash: specHash('h2') },
        ],
      });

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => a.name).sort()).to.deep.equal(['app1', 'sealed']);
    });

    // broadcastedAt says when these apps were installed here, and every consumer
    // compares it against other nodes' messages - so a stamp taken after the per-app
    // reads would out-rank a removal that happened while they ran.
    it('stamps the announcement when the list is taken, not when it is sent', async () => {
      let now = 1000;
      sinon.stub(Date, 'now').callsFake(() => now);
      // Time passes in the per-app reads between the snapshot and the message, as
      // it does on a real node.
      findOneInDatabaseStub.callsFake(async () => {
        now += 5000;
        return null;
      });

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(
        message.broadcastedAt,
        'stamped at the send, so the message claims to be newer than it is',
      ).to.equal(1000);
    });

    describe('what this node reports of each app\'s instructions', () => {
      it('adds the app\'s instruction report to its entry', async () => {
        instructionReportStub.withArgs('app1').resolves({ instructionsApplied: 1796119200000, ownerStopped: ['web'] });

        await peerNotification.checkAndNotifyPeersOfRunningApps();

        const [message] = storeAppRunningMessageStub.firstCall.args;
        expect(message.apps[0]).to.include({ name: 'app1', instructionsApplied: 1796119200000 });
        expect(message.apps[0].ownerStopped).to.deep.equal(['web']);
      });

      it('announces an app whose report cannot be read without it, and says so', async () => {
        instructionReportStub.rejects(new Error('database unavailable'));

        await peerNotification.checkAndNotifyPeersOfRunningApps();

        const [message] = storeAppRunningMessageStub.firstCall.args;
        expect(message.apps[0]).to.have.all.keys('name', 'hash', 'runningSince');
        sinon.assert.calledWithMatch(logStub.warn, /announced without its instruction report/);
      });
    });

    describe('when this node took each app', () => {
      it('announces the time from its placement record, not from its location row', async () => {
        placementsOfStub.resolves(new Map([['app1', new Date('2026-06-01T12:00:00.000Z')]]));
        findOneInDatabaseStub.resolves({ runningSince: new Date('2026-10-21T02:08:56.000Z') });

        await peerNotification.checkAndNotifyPeersOfRunningApps();

        const [message] = storeAppRunningMessageStub.firstCall.args;
        expect(message.apps).to.deep.equal([{ name: 'app1', hash: specHash('app1hash'), runningSince: '2026-06-01T12:00:00.000Z' }]);
        expect(findOneInDatabaseStub.called, 'the location row is not read for a recorded app').to.equal(false);
      });

      it('keeps announcing the recorded time when its own location row has lapsed', async () => {
        placementsOfStub.resolves(new Map([['app1', new Date('2026-06-01T12:00:00.000Z')]]));
        findOneInDatabaseStub.resolves(null);

        await peerNotification.checkAndNotifyPeersOfRunningApps();

        const [message] = storeAppRunningMessageStub.firstCall.args;
        expect(message.apps[0].runningSince).to.equal('2026-06-01T12:00:00.000Z');
      });

      it('announces an app with no record from its location row, and says so', async () => {
        placementsOfStub.resolves(new Map());
        findOneInDatabaseStub.resolves({ runningSince: new Date('2026-07-01T00:00:00.000Z') });

        await peerNotification.checkAndNotifyPeersOfRunningApps();

        const [message] = storeAppRunningMessageStub.firstCall.args;
        expect(message.apps[0].runningSince).to.equal('2026-07-01T00:00:00.000Z');
        expect(logStub.warn.calledWithMatch(/no placement record for app1/)).to.equal(true);
      });

      it('announces an app with neither a record nor a row as placed now', async () => {
        placementsOfStub.resolves(new Map());
        findOneInDatabaseStub.resolves(null);
        const before = Date.now();

        await peerNotification.checkAndNotifyPeersOfRunningApps();

        const [message] = storeAppRunningMessageStub.firstCall.args;
        expect(new Date(message.apps[0].runningSince).getTime()).to.be.within(before, Date.now());
      });
    });

    // No node stores an entry without a name and hash, and a node that has not
    // upgraded refuses the whole message for one - which would cost this node
    // every other app it holds.
    it('leaves out an installed app without a hash and announces the rest', async () => {
      installedAppsStub.resolves({
        status: 'success',
        data: [
          { name: 'app1', hash: specHash('app1hash'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] },
          { name: 'probe', version: 8, compose: [{ name: 'web', containerData: '/data' }] },
          { name: 'app2', hash: specHash('app2hash'), version: 4, compose: [{ name: 'c2', containerData: '/data' }] },
        ],
      });

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => a.name)).to.deep.equal(['app1', 'app2']);
      expect(signBroadcastStub.firstCall.args[0]).to.equal(message);
      expect(logStub.warn.calledWithMatch(/not announced: probe/)).to.equal(true);
    });

    it('announces an app whose update is switching at the version it held before, until its containers have started', async () => {
      installedAppsStub.resolves({
        status: 'success',
        data: [
          { name: 'app1', hash: specHash('app1new'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] },
          { name: 'app2', hash: specHash('app2hash'), version: 4, compose: [{ name: 'c2', containerData: '/data' }] },
        ],
      });
      switchesInProgressStub.resolves(new Map([['app1', specHash('app1old')]]));

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => [a.name, a.hash])).to.deep.equal([['app1', specHash('app1old')], ['app2', specHash('app2hash')]]);
    });

    it('announces nothing in a cycle where the updates switching cannot be read', async () => {
      switchesInProgressStub.rejects(new Error('connection reset'));

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      sinon.assert.notCalled(storeAppRunningMessageStub);
      sinon.assert.notCalled(signBroadcastStub);
    });

    it('announces nothing when no installed app has a hash', async () => {
      installedAppsStub.resolves({
        status: 'success',
        data: [{ name: 'probe', version: 8, compose: [{ name: 'web', containerData: '/data' }] }],
      });

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      expect(storeAppRunningMessageStub.called).to.equal(false);
      expect(sendToAllStub.called).to.equal(false);
    });

    // Every peer applies the store's rule, so a message this node refuses is one
    // no peer keeps either.
    it('broadcasts nothing its own store refuses', async () => {
      storeAppRunningMessageStub.resolves(new Error('Invalid Flux App Running message: apps array exceeds maxAppsPerNode'));

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      expect(storeAppRunningMessageStub.calledOnce).to.equal(true);
      expect(sendToAllStub.called, 'a refused announcement is not sent').to.equal(false);
      expect(storeAppStateEventStub.called).to.equal(false);
      expect(logStub.error.calledWithMatch(/refuses its own announcement/)).to.equal(true);
    });

    // An empty snapshot must NEVER be broadcast: on the receive side an empty v2
    // message deletes every appsLocations row for the sender's IP - and the sender
    // stores its own message first, so it erases its own network presence. The
    // legitimate corrections all have targeted mechanisms (fluxappremoved on
    // uninstall, sigterm/TTL row expiry for wiped or dead nodes).
    // A node with apps installed can no longer produce an empty snapshot: the set
    // comes from what is installed, so containers not started yet do not empty it.
    it('announces its installed apps on the first run after boot, containers not started yet', async () => {
      await peerNotification.checkAndNotifyPeersOfRunningApps();

      expect(storeAppRunningMessageStub.calledOnce, 'the node announces what it holds').to.be.true;
      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => a.name)).to.deep.equal(['app1']);
    });

    it('never broadcasts an empty snapshot - wiped-node shape (nothing installed)', async () => {
      installedAppsStub.resolves({ status: 'success', data: [] });
      await peerNotification.checkAndNotifyPeersOfRunningApps(); // first run after boot
      expect(storeAppRunningMessageStub.called, 'must not store an empty snapshot (self-wipe)').to.be.false;
      expect(sendToAllStub.called, 'must not broadcast an empty snapshot').to.be.false;
    });

    it('takes no snapshot before boot has decided the installed apps', async () => {
      let decide;
      waitForBootAppsDecidedStub.callsFake(() => new Promise((resolve) => { decide = resolve; }));

      const callPromise = peerNotification.checkAndNotifyPeersOfRunningApps();
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(installedAppsStub.called, 'read the installed apps before boot decided them').to.be.false;
      expect(sendToAllStub.called).to.be.false;

      decide();
      await callPromise;
      expect(sendToAllStub.calledOnce, 'the announcement goes out once boot has decided').to.be.true;
      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => a.name)).to.deep.equal(['app1']);
    });

    it('names no app until the app database is current', async () => {
      appDatabase.close('not synced');

      const cycle = peerNotification.checkAndNotifyPeersOfRunningApps();
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(installedAppsStub.called, 'read the installed apps from an app database not current').to.be.false;

      appDatabase.open('synced');
      await cycle;
      expect(sendToAllStub.calledOnce).to.be.true;
    });

    it('renews the lapse of each app the announcement it sent named, from the announcement', async () => {
      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      sinon.assert.calledOnceWithExactly(announcedStub, message.broadcastedAt, ['app1']);
      expect(announcedStub.calledAfter(sendToAllStub)).to.be.true;
    });

    it('moves no lapse, and records nothing, when this node cannot be heard', async () => {
      canSendMessagesStub.returns(false);

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      sinon.assert.notCalled(storeAppRunningMessageStub);
      sinon.assert.notCalled(announcedStub);
    });

    it('moves no lapse for an announcement its own store refuses', async () => {
      storeAppRunningMessageStub.resolves(new Error('refused'));

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      sinon.assert.notCalled(announcedStub);
    });

    it('renews no lapse when it could not sign the announcement', async () => {
      signBroadcastStub.resolves(null);

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      sinon.assert.notCalled(sendToAllStub);
      sinon.assert.notCalled(announcedStub);
    });

    it('reads no placement record before every app installed at start has one', async () => {
      let openBackfillGate;
      waitForBackfillStub.callsFake(() => new Promise((resolve) => { openBackfillGate = resolve; }));

      const callPromise = peerNotification.checkAndNotifyPeersOfRunningApps();
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(placementsOfStub.called, 'read the records before the backfill finished').to.be.false;
      expect(sendToAllStub.called).to.be.false;

      openBackfillGate();
      await callPromise;
      expect(placementsOfStub.calledOnce).to.be.true;
      expect(sendToAllStub.calledOnce).to.be.true;
    });

    it('announces as soon as this node learns its address', async () => {
      let learnAddress;
      waitForLocalSocketAddressStub.callsFake(() => new Promise((resolve) => { learnAddress = resolve; }));

      const callPromise = peerNotification.checkAndNotifyPeersOfRunningApps();
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(sendToAllStub.called, 'broadcast before the node knew its address').to.be.false;

      learnAddress('192.168.1.1:16127');
      await callPromise;
      expect(sendToAllStub.calledOnce).to.be.true;
      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.ip).to.equal('192.168.1.1:16127');
    });

    // A move of this node's own switches its address inside the cycle lock, so
    // the address is the one held when the snapshot is stamped.
    it('announces at the address this node holds when the snapshot is taken', async () => {
      waitForLocalSocketAddressStub.resolves('192.168.1.1:16127');
      getKnownLocalSocketAddressStub.callsFake(() => (announceCycle.locked ? '192.168.1.2:16127' : '192.168.1.1:16127'));

      await peerNotification.checkAndNotifyPeersOfRunningApps();

      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.ip).to.equal('192.168.1.2:16127');
    });

    // A removal waits for a cycle in flight; a cycle still waiting for the node's
    // address has taken no snapshot and holds up no removal.
    it('is not in flight while it waits for the node\'s address', async () => {
      let learnAddress;
      waitForLocalSocketAddressStub.callsFake(() => new Promise((resolve) => { learnAddress = resolve; }));

      const callPromise = peerNotification.checkAndNotifyPeersOfRunningApps();
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(announceCycle.locked, 'in flight while waiting for the address').to.equal(false);

      learnAddress('192.168.1.1:16127');
      await callPromise;
      expect(announceCycle.locked).to.equal(false);
      expect(sendToAllStub.calledOnce).to.be.true;
    });

    // g:/r: apps needed a carve-out while the set came from run-state, because a
    // masterSlave app stops its slave components deliberately. They need none now.
    it('announces g:/r: apps with stopped components, without a carve-out', async () => {
      installedAppsStub.resolves({
        status: 'success',
        data: [
          { name: 'app1', hash: specHash('app1hash'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] },
          { name: 'gapp', hash: specHash('gapphash'), version: 4, compose: [{ name: 'gc', containerData: 'g:/data' }] },
          { name: 'rapp', hash: specHash('rapphash'), version: 4, compose: [{ name: 'rc', containerData: 'r:/data' }] },
        ],
      });
      // neither gapp's nor rapp's containers are running
      await peerNotification.checkAndNotifyPeersOfRunningApps();
      const [message] = storeAppRunningMessageStub.firstCall.args;
      expect(message.apps.map((a) => a.name).sort()).to.deep.equal(['app1', 'gapp', 'rapp']);
    });
  });

  describe('the announcement period', () => {
    // A node writes its OWN location row when it announces, and that row expires
    // on a TTL. So the period is a contract: announce later than the row lives
    // and the node stops being a holder of its own apps. These drive a cycle of
    // a known length against a known interval and read the gap to the next
    // announcement.
    //
    // hrtime is faked alongside the timers because the schedule is measured
    // monotonically. Faking setTimeout alone leaves the elapsed reading real,
    // every cycle then measures as ~0ms, and all four of these pass against the
    // defect they exist to catch.
    let clock;

    // Only the cycles under measurement are slow. A rescheduled cycle that is
    // slow too reschedules at zero again, and tickAsync then drains an endless
    // chain of them rather than returning.
    const runOneCycle = async (opts) => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'hrtime'] });
      let cycles = 0;
      // The elapsed time is injected through a call the cycle actually makes.
      // Reading the installed set is that call; container state is not consulted.
      const installedApps = sinon.stub().callsFake(async () => {
        cycles += 1;
        if (opts.cycleMs && cycles <= (opts.slowCycles ?? 1)) clock.tick(opts.cycleMs);
        return {
          status: 'success',
          data: [{ name: 'app1', hash: specHash('app1hash'), version: 4, compose: [{ name: 'c1', containerData: '/data' }] }],
        };
      });
      const mod = loadPeerNotification({ ...opts, installedApps });
      // Through the lifecycle rather than a bare announcement: an announcement
      // asked for on its own does not arm the loop, which is what makes a stop
      // taken during one final.
      mod.startBroadcasting();
      await clock.tickAsync(0);
      return mod;
    };

    afterEach(() => {
      clock?.restore();
      clock = null;
    });

    it('subtracts the time the cycle took from the wait for the next one', async () => {
      await runOneCycle({ announceIntervalMs: 30000, cycleMs: 20000 });
      const announced = sendToAllStub.callCount;

      await clock.tickAsync(9999);
      expect(sendToAllStub.callCount, 'announced before the interval was up').to.equal(announced);

      await clock.tickAsync(1);
      expect(
        sendToAllStub.callCount,
        'the cycle time was added to the interval rather than subtracted from it',
      ).to.equal(announced + 1);
    });

    it('announces again immediately when a cycle outran its whole interval', async () => {
      // The first cycle takes 40s against a 30s interval, so its successor is
      // due before it finishes: clamped at zero rather than scheduled into the
      // past, which is the most the node can do.
      await runOneCycle({ announceIntervalMs: 30000, cycleMs: 40000 });

      expect(
        sendToAllStub.callCount,
        'a cycle that outran its interval waited another whole one',
      ).to.equal(2);
    });

    it('says a cycle no longer fits its interval once, not on every cycle', async () => {
      const mod = await runOneCycle({ announceIntervalMs: 30000, cycleMs: 40000, slowCycles: 2 });
      // Driven rather than left to the timer, so the second overrun is the only
      // thing between the two readings.
      await mod.checkAndNotifyPeersOfRunningApps();

      const said = logStub.warn.getCalls()
        .filter((call) => /announcing itself less often/.test(String(call.args[0])));
      expect(said, 'the overrun is reported on the transition, not per cycle').to.have.lengthOf(1);
    });

    it('stays stopped when the stop lands while a cycle is running', async () => {
      // The cycle ends by arming its successor, so a stop that only clears the
      // pending timer is undone by the work it was trying to end.
      const mod = await runOneCycle({ announceIntervalMs: 30000, cycleMs: 20000 });

      // Taken while a cycle is in flight, which is the only case that matters:
      // a stop at an idle moment has nothing to be undone by.
      const inFlight = mod.checkAndNotifyPeersOfRunningApps();
      const stopping = mod.stopBroadcasting();
      await clock.tickAsync(0);
      await inFlight;
      await stopping;
      const announced = sendToAllStub.callCount;

      await clock.tickAsync(600000);
      expect(
        sendToAllStub.callCount,
        'the loop outlived the stop and went on announcing',
      ).to.equal(announced);
    });

    it('returns from a stop only once the cycle in flight has finished', async () => {
      const mod = await runOneCycle({ announceIntervalMs: 30000, cycleMs: 20000 });
      let cycleDone = false;
      const inFlight = mod.checkAndNotifyPeersOfRunningApps().then(() => { cycleDone = true; });

      const stopped = mod.stopBroadcasting().then(() => cycleDone);
      await clock.tickAsync(0);
      await inFlight;

      expect(
        await stopped,
        'the stop returned while the cycle it was stopping was still running',
      ).to.equal(true);
    });

    it('announces again when asked to, without restarting the loop it stopped', async () => {
      // The install-complete and container-started hooks call this directly. It
      // is a request to announce, not a request to resume announcing.
      const mod = await runOneCycle({ announceIntervalMs: 30000, cycleMs: 20000 });
      await mod.stopBroadcasting();
      const announced = sendToAllStub.callCount;

      await mod.checkAndNotifyPeersOfRunningApps();
      expect(sendToAllStub.callCount, 'the explicit announcement was refused').to.equal(announced + 1);

      await clock.tickAsync(600000);
      expect(
        sendToAllStub.callCount,
        'announcing once restarted the loop that had been stopped',
      ).to.equal(announced + 1);
    });

    it('announces on the interval the expiry derives, not on one of its own', async () => {
      // 60s of expiry derives a 28s announce: two to a lifetime, with slack.
      await runOneCycle({ announceIntervalMs: 28000 });
      const announced = sendToAllStub.callCount;

      await clock.tickAsync(27999);
      expect(sendToAllStub.callCount).to.equal(announced);

      await clock.tickAsync(1);
      expect(
        sendToAllStub.callCount,
        'the announcement did not follow the derived interval',
      ).to.equal(announced + 1);
    });
  });

  describe('announcing now', () => {
    const settle = async () => {
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); // eslint-disable-line no-await-in-loop
    };

    afterEach(() => peerNotification.stopBroadcasting());

    it('announces at once, rather than at the next cycle, while it announces', async () => {
      peerNotification.initialize();
      peerNotification.startBroadcasting();
      await settle();
      sendToAllStub.resetHistory();

      peerNotification.announceNow('the apps stopped for a lost database run again');
      await settle();

      sinon.assert.calledOnce(sendToAllStub);
    });

    it('announces nothing while it does not announce', async () => {
      peerNotification.initialize();

      peerNotification.announceNow('the apps stopped for a lost database run again');
      await settle();

      sinon.assert.notCalled(sendToAllStub);
    });
  });

  describe('announcing after losing and regaining message capability', () => {
    const settle = async () => {
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); // eslint-disable-line no-await-in-loop
    };
    const started = async () => {
      peerNotification.initialize();
      peerNotification.startBroadcasting();
      await settle();
      sendToAllStub.resetHistory();
    };

    afterEach(() => peerNotification.stopBroadcasting());

    it('announces at once when capability returns with no move behind it', async () => {
      await started();

      capabilityChanged(true);
      await settle();

      sinon.assert.calledOnce(sendToAllStub);
    });

    it('announces a move on its first list update after capability returns, and once', async () => {
      await started();
      ownMoveChanged(true);
      ownMoveChanged(false);
      capabilityChanged(false);

      capabilityChanged(true);
      await settle();
      sinon.assert.notCalled(sendToAllStub);

      listUpdated();
      await settle();
      sinon.assert.calledOnce(sendToAllStub);

      listUpdated();
      listUpdated();
      listUpdated();
      await settle();
      sinon.assert.calledOnce(sendToAllStub);
    });

    it('counts list updates from capability returning, not from the move', async () => {
      await started();
      ownMoveChanged(true);
      listUpdated();
      listUpdated();
      listUpdated();
      await settle();
      sinon.assert.notCalled(sendToAllStub);

      capabilityChanged(true);
      await settle();
      sinon.assert.notCalled(sendToAllStub);
      listUpdated();
      await settle();
      sinon.assert.calledOnce(sendToAllStub);
    });

    it('starts the count again when capability goes and returns', async () => {
      await started();
      ownMoveChanged(true);
      capabilityChanged(true);
      capabilityChanged(false);
      listUpdated();
      await settle();
      sinon.assert.notCalled(sendToAllStub);

      capabilityChanged(true);
      await settle();
      sinon.assert.notCalled(sendToAllStub);
      listUpdated();
      await settle();
      sinon.assert.calledOnce(sendToAllStub);
    });

    it('sends kept removals once its peers have had time to list it where it moved, not before', async () => {
      await started();
      announceKeptRemovalsStub.resetHistory();
      ownMoveChanged(true);
      capabilityChanged(true);
      // a timed cycle inside the wait announces what it runs, and sends no kept removal
      await peerNotification.checkAndNotifyPeersOfRunningApps();
      sinon.assert.notCalled(announceKeptRemovalsStub);

      ownMoveChanged(true);
      capabilityChanged(false);
      capabilityChanged(true);
      await settle();
      sinon.assert.notCalled(announceKeptRemovalsStub);
      listUpdated();
      await settle();
      sinon.assert.calledOnce(announceKeptRemovalsStub);
    });

    it('needs no further announcement for a move a timed cycle has announced', async () => {
      await started();
      ownMoveChanged(true);
      capabilityChanged(true);
      await peerNotification.checkAndNotifyPeersOfRunningApps();
      await settle();
      sinon.assert.calledOnce(sendToAllStub);

      listUpdated();
      listUpdated();
      listUpdated();
      await settle();
      sinon.assert.calledOnce(sendToAllStub);
    });

    it('announces nothing while it is not broadcasting', async () => {
      peerNotification.initialize();
      ownMoveChanged(true);

      capabilityChanged(true);
      listUpdated();
      listUpdated();
      listUpdated();
      await settle();

      sinon.assert.notCalled(sendToAllStub);
    });
  });
});
