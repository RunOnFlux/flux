const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('fs').promises;
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const daemonServiceFluxnodeRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceFluxnodeRpcs');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const daemonServiceUtils = require('../../ZelBack/src/services/daemonService/daemonServiceUtils');
const daemonServiceNetworkRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceNetworkRpcs');
const benchmarkService = require('../../ZelBack/src/services/benchmarkService');
const fluxCommunicationUtils = require('../../ZelBack/src/services/fluxCommunicationUtils');
const networkStateService = require('../../ZelBack/src/services/networkStateService');
const serviceHelper = require('../../ZelBack/src/services/serviceHelper');
const geolocationService = require('../../ZelBack/src/services/geolocationService');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const appUninstaller = require('../../ZelBack/src/services/appLifecycle/appUninstaller');
const enterpriseHelper = require('../../ZelBack/src/services/utils/enterpriseHelper');
const { RemovalOutcome } = require('../../ZelBack/src/services/utils/removalOutcome');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const nodeDosState = require('../../ZelBack/src/services/nodeDosState');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const spawnerControl = require('../../ZelBack/src/services/utils/spawnerControl');
const fluxEventBus = require('../../ZelBack/src/services/utils/fluxEventBus');
const { AsyncGate } = require('../../ZelBack/src/services/utils/asyncGate');
const log = require('../../ZelBack/src/lib/log');
const { Collection } = require('mongodb');
const { requireMongo, releaseMongo } = require('./dbTestHelper');

describe('fluxNetworkHelper own address tests', () => {
  after(releaseMongo);

  before(requireMongo);

  const PEERS = ['203.0.113.201:16127', '203.0.113.202:16127', '203.0.113.203:16127'];

  let records;
  let moved;
  let restarted;
  let listedHere;
  let originalUserConfig;

  const configure = (ipaddress) => {
    globalThis.userconfig = { initial: { ipaddress, apiport: 16127, zelid: '', kadena: '' } };
  };
  const adopt = (socketAddress, movedFrom = null) => records.insertOne({ _id: 'own', socketAddress, movedFrom });
  const record = () => records.findOne({ _id: 'own' }, { projection: { _id: 0, socketAddress: 1, movedFrom: 1 } });

  beforeEach(async () => {
    await dbHelper.initiateDB();
    records = dbHelper.databaseConnection().db(config.database.local.database).collection(config.database.local.collections.ownAddress);
    await records.deleteMany({});
    originalUserConfig = globalThis.userconfig;
    sinon.stub(fs, 'writeFile').resolves();
    sinon.stub(daemonServiceFluxnodeRpcs, 'createConfirmationTransaction').resolves({ status: 'success', data: { status: 'Successfully Sent', txid: 'confirmtx' } });
    // listed at an address no case holds, last confirmed long enough ago for another,
    // by a fluxd that decides no address: FluxOS is the one that confirms
    sinon.stub(daemonServiceFluxnodeRpcs, 'getFluxNodeStatus').resolves({ status: 'success', data: { ip: '192.0.2.250:16127', last_confirmed_height: 0 } });
    sinon.stub(daemonServiceNetworkRpcs, 'getNetworkInfo').resolves({ status: 'success', data: {} });
    sinon.stub(daemonServiceMiscRpcs, 'chainHeight').returns(1000);
    // fluxd's mempool holds the confirmation it accepted
    sinon.stub(daemonServiceUtils, 'executeCall').callThrough()
      .withArgs('getRawMemPool', [false]).resolves({ status: 'success', data: ['confirmtx'] });
    sinon.stub(geolocationService, 'setNodeGeolocation');
    // the lookup found where the node now is, unless a case says
    sinon.stub(geolocationService, 'getNodeGeolocation').callsFake(async () => {
      const own = await records.findOne({ _id: 'own' });
      return own?.socketAddress ? { ip: own.socketAddress.split(':')[0] } : null;
    });
    sinon.spy(spawnerControl, 'setMoveDue');
    sinon.stub(appQueryService, 'installedApps').resolves({ status: 'success', data: [] });
    sinon.stub(serviceHelper, 'axiosGet').rejects(new Error('unreachable'));
    // the peers asked whether a Flux node is at an address: none finds one unless a case says
    serviceHelper.axiosGet.withArgs(sinon.match(/\/flux\/checkfluxavailability/)).resolves({ data: { status: 'error' } });
    sinon.stub(networkStateService, 'getRandomExternalObserver')
      .callsFake(async (own, { exclude = [] } = {}) => PEERS.find((peer) => !exclude.includes(peer)) ?? null);
    sinon.stub(serviceHelper, 'delay').resolves();
    moved = sinon.stub().resolves();
    fluxNetworkHelper.setOnOwnAddressMoved(moved);
    restarted = sinon.stub().callsFake(async (apps) => ({ asked: apps.length, components: apps.length }));
    fluxNetworkHelper.setOnAddressChanged(restarted);
    // the installed apps the network lists at an address: none unless a case says
    listedHere = sinon.stub().resolves([]);
    fluxNetworkHelper.setInstalledAppsListedAt(listedHere);
    fluxNetworkHelper.setLocalSocketAddress(null);
  });

  afterEach(async () => {
    sinon.restore();
    await spawnerControl.setMoveDue(false);
    fluxNetworkHelper.setOnOwnAddressMoved(null);
    fluxNetworkHelper.setOnAddressChanged(null);
    fluxNetworkHelper.setInstalledAppsListedAt(null);
    globalThis.userconfig = originalUserConfig;
    await records.deleteMany({});
  });

  it('adopts the reported address when it holds none and the configured IP is the reported one', async () => {
    configure('198.51.100.1');

    await fluxNetworkHelper.handleOwnAddress('198.51.100.1:16127');

    sinon.assert.notCalled(moved);
    expect(await record()).to.deep.equal({ socketAddress: '198.51.100.1:16127', movedFrom: null });
  });

  it('takes a port moved away from the adopted address as a move, and keeps the apps where they are', async () => {
    configure('198.51.100.2');
    await adopt('198.51.100.2:16127');

    await fluxNetworkHelper.handleOwnAddress('198.51.100.2:16157');

    sinon.assert.calledOnceWithExactly(moved, '198.51.100.2:16127', '198.51.100.2:16157', sinon.match.number);
    sinon.assert.notCalled(serviceHelper.axiosGet);
    sinon.assert.calledOnce(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
    sinon.assert.notCalled(fs.writeFile);
    sinon.assert.notCalled(appQueryService.installedApps);
    sinon.assert.notCalled(geolocationService.setNodeGeolocation);
    expect(await record()).to.deep.equal({ socketAddress: '198.51.100.2:16157', movedFrom: '198.51.100.2:16127' });
  });

  it('takes an IP moved away from the adopted address as a move whatever the chain already lists', async () => {
    configure('198.51.100.3');
    await adopt('198.51.100.3:16127');
    daemonServiceFluxnodeRpcs.getFluxNodeStatus.resolves({ status: 'success', data: { ip: '198.51.100.33:16127' } });

    await fluxNetworkHelper.handleOwnAddress('198.51.100.33:16127');

    sinon.assert.calledOnceWithExactly(moved, '198.51.100.3:16127', '198.51.100.33:16127', sinon.match.number);
    sinon.assert.calledWithMatch(fs.writeFile, sinon.match.string, sinon.match(/ipaddress: '198.51.100.33',/));
    sinon.assert.calledOnce(geolocationService.setNodeGeolocation);
    expect(await record()).to.deep.equal({ socketAddress: '198.51.100.33:16127', movedFrom: '198.51.100.3:16127' });
  });

  it('holding no address, takes the configured IP at the port the network lists it at as the address it left', async () => {
    configure('198.51.100.4');
    daemonServiceFluxnodeRpcs.getFluxNodeStatus.resolves({ status: 'success', data: { ip: '198.51.100.4:16137' } });
    listedHere.withArgs('198.51.100.4:16137').resolves(['ranthere']);

    await fluxNetworkHelper.handleOwnAddress('198.51.100.44:16137');

    sinon.assert.calledOnceWithExactly(moved, '198.51.100.4:16137', '198.51.100.44:16137', sinon.match.number);
    sinon.assert.calledTwice(serviceHelper.axiosGet.withArgs('http://198.51.100.4:16137/flux/version'));
  });

  describe('holding no address, with nothing answering at the configured one', () => {
    it('tells the network it moved when it ran apps there, and confirms the new address', async () => {
      configure('198.51.100.15');
      listedHere.withArgs('198.51.100.15:16127').resolves(['ranthere']);

      await fluxNetworkHelper.handleOwnAddress('198.51.100.16:16127');

      sinon.assert.calledOnceWithExactly(moved, '198.51.100.15:16127', '198.51.100.16:16127', sinon.match.number);
      sinon.assert.calledOnce(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      sinon.assert.calledWithMatch(fs.writeFile, sinon.match.string, sinon.match(/ipaddress: '198.51.100.16',/));
      expect(await record()).to.deep.equal({ socketAddress: '198.51.100.16:16127', movedFrom: '198.51.100.15:16127' });
    });

    it('adopts the new address without a move when it ran no apps there', async () => {
      configure('198.51.100.17');

      await fluxNetworkHelper.handleOwnAddress('198.51.100.18:16127');

      sinon.assert.notCalled(moved);
      sinon.assert.calledOnce(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      sinon.assert.calledWithMatch(fs.writeFile, sinon.match.string, sinon.match(/ipaddress: '198.51.100.18',/));
      sinon.assert.calledOnce(geolocationService.setNodeGeolocation);
      expect(await record()).to.deep.equal({ socketAddress: '198.51.100.18:16127', movedFrom: '198.51.100.17:16127' });
    });

    it('restarts its installed apps on the new address, without a move, when the network lists none of them there', async () => {
      configure('198.51.100.19');
      appQueryService.installedApps.resolves({ status: 'success', data: [{ name: 'expiredrows', version: 4 }] });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.20:16127');

      sinon.assert.notCalled(moved);
      sinon.assert.calledOnce(restarted);
      expect(restarted.firstCall.args[0].map((app) => app.name)).to.deep.equal(['expiredrows']);
    });

    it('adopts nothing while whether it ran apps there cannot be read, and acts on the address again later', async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
      configure('198.51.100.90');
      listedHere.rejects(new Error('db down'));

      await fluxNetworkHelper.handleOwnAddress('198.51.100.91:16127');

      sinon.assert.notCalled(moved);
      sinon.assert.notCalled(fs.writeFile);
      expect(await record()).to.equal(null);

      listedHere.resolves(['ranthere']);
      fluxNetworkHelper.setLocalSocketAddress('198.51.100.91:16127');
      const told = new Promise((resolve) => { moved.callsFake(async () => resolve()); });
      await clock.tickAsync(60 * 1000);
      await told;
      // queued behind the retry, so it returns once the retry has finished
      await fluxNetworkHelper.handleOwnAddress('198.51.100.91:16127');

      sinon.assert.calledOnceWithExactly(moved, '198.51.100.90:16127', '198.51.100.91:16127', sinon.match.number);
      expect(await record()).to.deep.equal({ socketAddress: '198.51.100.91:16127', movedFrom: '198.51.100.90:16127' });
    });

    it('adopts the new address without a move when nothing reports what it ran', async () => {
      configure('198.51.100.21');
      fluxNetworkHelper.setInstalledAppsListedAt(null);

      await fluxNetworkHelper.handleOwnAddress('198.51.100.22:16127');

      sinon.assert.notCalled(moved);
      sinon.assert.calledOnce(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
    });
  });

  it('tells the network it moved from an address it recorded, whatever the network lists there', async () => {
    configure('198.51.100.23');
    await adopt('198.51.100.23:16127');

    await fluxNetworkHelper.handleOwnAddress('198.51.100.24:16127');

    sinon.assert.notCalled(listedHere);
    sinon.assert.calledOnceWithExactly(moved, '198.51.100.23:16127', '198.51.100.24:16127', sinon.match.number);
  });

  it('holding no address, adopts the reported one without a move while a Flux node answers at the configured address', async () => {
    configure('198.51.100.11');
    serviceHelper.axiosGet.withArgs('http://198.51.100.11:16127/flux/version').resolves({ data: { status: 'success' } });

    await fluxNetworkHelper.handleOwnAddress('198.51.100.12:16127');

    sinon.assert.notCalled(moved);
    sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
    sinon.assert.notCalled(fs.writeFile);
    expect(await record()).to.deep.equal({ socketAddress: '198.51.100.12:16127', movedFrom: null });
  });

  it('holding no address, makes no move when it cannot reach the configured address but a peer can', async () => {
    configure('198.51.100.15');
    listedHere.resolves(['ranthere']);
    serviceHelper.axiosGet.withArgs(sinon.match(/\/flux\/checkfluxavailability/)).resolves({ data: { status: 'success' } });

    await fluxNetworkHelper.handleOwnAddress('198.51.100.16:16127');

    sinon.assert.notCalled(moved);
    sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
    sinon.assert.notCalled(fs.writeFile);
    expect(await record()).to.deep.equal({ socketAddress: '198.51.100.16:16127', movedFrom: null });
  });

  it('holding no address, makes no move while fewer peers than it needs answer whether a node is at the configured address', async () => {
    configure('198.51.100.17');
    listedHere.resolves(['ranthere']);
    serviceHelper.axiosGet.withArgs(sinon.match(/\/flux\/checkfluxavailability/)).rejects(new Error('unreachable'));

    await fluxNetworkHelper.handleOwnAddress('198.51.100.18:16127');

    sinon.assert.notCalled(moved);
    sinon.assert.notCalled(fs.writeFile);
  });

  it('holding no address, makes no move when the node at the configured address answers once the restart grace has passed', async () => {
    configure('198.51.100.13');
    serviceHelper.axiosGet.withArgs('http://198.51.100.13:16127/flux/version')
      .onFirstCall().rejects(new Error('restarting'))
      .onSecondCall().resolves({ data: { status: 'success' } });

    await fluxNetworkHelper.handleOwnAddress('198.51.100.14:16127');

    sinon.assert.calledOnce(serviceHelper.delay);
    sinon.assert.notCalled(moved);
    sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
  });

  it('does nothing for the address it already holds', async () => {
    configure('198.51.100.5');
    await adopt('198.51.100.5:16127');

    await fluxNetworkHelper.handleOwnAddress('198.51.100.5:16127');

    sinon.assert.notCalled(moved);
    sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
  });

  it('handles changes one at a time, so the same move is made once', async () => {
    configure('198.51.100.6');
    await adopt('198.51.100.6:16127');

    await Promise.all([
      fluxNetworkHelper.handleOwnAddress('198.51.100.6:16157'),
      fluxNetworkHelper.handleOwnAddress('198.51.100.6:16157'),
    ]);

    sinon.assert.calledOnce(moved);
  });

  it('handles the address it already knows when the watch starts', async () => {
    configure('198.51.100.7');
    await adopt('198.51.100.7:16127');
    fluxNetworkHelper.setLocalSocketAddress('198.51.100.7:16157');

    const stop = fluxNetworkHelper.startOwnAddressWatch();
    expect(fluxNetworkHelper.startOwnAddressWatch(), 'a second start returns the same watch').to.be.a('function');
    await fluxNetworkHelper.handleOwnAddress('198.51.100.7:16157');
    await stop();
    fluxNetworkHelper.setLocalSocketAddress(null);

    sinon.assert.calledOnceWithExactly(moved, '198.51.100.7:16127', '198.51.100.7:16157', sinon.match.number);
  });

  it('acts on each change of the address once the watch has started, and on none once it has stopped', async () => {
    configure('198.51.100.10');
    await adopt('198.51.100.10:16127');
    fluxNetworkHelper.setLocalSocketAddress('198.51.100.10:16127');

    const stop = fluxNetworkHelper.startOwnAddressWatch();
    fluxNetworkHelper.setLocalSocketAddress('198.51.100.10:16157');
    await fluxNetworkHelper.handleOwnAddress('198.51.100.10:16157');
    await stop();
    fluxNetworkHelper.setLocalSocketAddress('198.51.100.10:16167');
    await fluxNetworkHelper.handleOwnAddress('198.51.100.10:16157');
    fluxNetworkHelper.setLocalSocketAddress(null);

    sinon.assert.calledOnceWithExactly(moved, '198.51.100.10:16127', '198.51.100.10:16157', sinon.match.number);
  });

  it('settles a stop of the watch only once the work the watch queued has finished', async () => {
    configure('198.51.100.11');
    await adopt('198.51.100.11:16127');
    let told;
    moved.onFirstCall().callsFake(() => new Promise((resolve) => { told = resolve; }));

    const stop = fluxNetworkHelper.startOwnAddressWatch();
    try {
      fluxNetworkHelper.setLocalSocketAddress('198.51.100.11:16157');
      const giveUpAt = Date.now() + 10000;
      // eslint-disable-next-line no-await-in-loop
      while (!told && Date.now() < giveUpAt) await new Promise((resolve) => { setImmediate(resolve); });
      expect(told, 'fixture: the watch\'s pass is telling the move').to.be.a('function');
      let stopped = false;
      const stopping = stop().then(() => { stopped = true; });
      await new Promise((resolve) => { setImmediate(resolve); });

      expect(stopped, 'settled while the pass it queued was running').to.equal(false);
      told();
      await stopping;
    } finally {
      told?.();
      await stop();
      fluxNetworkHelper.setLocalSocketAddress(null);
    }
  });

  describe('this node\'s address through its own move', () => {
    let recordedAtSwitch;
    const settle = () => new Promise((resolve) => { setImmediate(resolve); });
    // Lets the event loop run until `reached()` holds, failing rather than spinning.
    // A wait the code under test may never satisfy takes a budget inside the
    // test's own timeout, so its `finally` still runs.
    async function until(reached, label, budgetMs = 10000) {
      const giveUpAt = Date.now() + budgetMs;
      while (!reached() && Date.now() < giveUpAt) await settle(); // eslint-disable-line no-await-in-loop
      if (!reached()) throw new Error(`${label} never happened`);
    }

    // A node that holds `socketAddress` as its own, recorded and in use.
    async function holding(socketAddress, movedFrom = null) {
      await adopt(socketAddress, movedFrom);
      await fluxNetworkHelper.handleOwnAddress(socketAddress);
      fluxNetworkHelper.setLocalSocketAddress(socketAddress);
    }

    beforeEach(() => {
      recordedAtSwitch = sinon.stub().resolves();
      fluxNetworkHelper.setOnOwnAddressRecorded(recordedAtSwitch);
    });

    afterEach(() => {
      fluxNetworkHelper.setOnOwnAddressRecorded(null);
    });

    it('switches to the new address only once the move is recorded with its rows, before telling the network', async () => {
      configure('198.51.100.131');
      await holding('198.51.100.131:16127');
      let heldWhileRecording;
      recordedAtSwitch.callsFake(async () => { heldWhileRecording = fluxNetworkHelper.getKnownLocalSocketAddress(); });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.132:16127');

      sinon.assert.calledOnceWithExactly(recordedAtSwitch, '198.51.100.131:16127', '198.51.100.132:16127', sinon.match.number);
      expect(heldWhileRecording, 'the address while the move is recorded').to.equal('198.51.100.131:16127');
      expect(fluxNetworkHelper.getKnownLocalSocketAddress()).to.equal('198.51.100.132:16127');
      sinon.assert.callOrder(recordedAtSwitch, moved);
    });

    it('stamps the move with its switch, and tells the network the move it recorded, at that time', async () => {
      configure('198.51.100.135');
      await holding('198.51.100.135:16127');
      let recordedAt;
      recordedAtSwitch.callsFake(async () => { recordedAt = Date.now(); });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.136:16127');

      const { movedAt, switchedAt } = await records.findOne({ _id: 'own' });
      expect(switchedAt, 'switched after the move was decided').to.be.at.least(movedAt);
      expect(switchedAt, 'stamped before it is recorded').to.be.at.most(recordedAt);
      sinon.assert.calledOnceWithExactly(recordedAtSwitch, '198.51.100.135:16127', '198.51.100.136:16127', switchedAt);
      sinon.assert.calledOnceWithExactly(moved, '198.51.100.135:16127', '198.51.100.136:16127', switchedAt);
    });

    it('takes the move\'s time from its record when a previous process stamped the switch', async () => {
      configure('198.51.100.138');
      await holding('198.51.100.137:16127');
      const switchedAt = Date.now() - 60000;
      // what a process that stamped the switch and stopped before telling the network leaves
      await records.updateOne({ _id: 'own' }, {
        $set: {
          socketAddress: '198.51.100.138:16127',
          movedFrom: '198.51.100.137:16127',
          movedAt: switchedAt - 5000,
          switchedAt,
          ipChanged: true,
          announce: true,
          announcedAt: null,
          settledAt: null,
        },
      });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.138:16127');

      sinon.assert.calledOnceWithExactly(recordedAtSwitch, '198.51.100.137:16127', '198.51.100.138:16127', switchedAt);
      sinon.assert.calledOnceWithExactly(moved, '198.51.100.137:16127', '198.51.100.138:16127', switchedAt);
    });

    it('switches once per move: a later pass of it carries no rows at the address it left', async () => {
      configure('198.51.100.141');
      await holding('198.51.100.141:16127');
      // A pass that does not settle the move, so the next one reconciles it again.
      daemonServiceFluxnodeRpcs.createConfirmationTransaction.resolves({ status: 'error' });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.142:16127');
      await fluxNetworkHelper.handleOwnAddress('198.51.100.142:16127');

      expect((await records.findOne({ _id: 'own' })).settledAt, 'fixture: the move is not settled').to.not.equal((await records.findOne({ _id: 'own' })).movedAt);
      sinon.assert.calledOnce(recordedAtSwitch);
    });

    it('serves the address it holds while a new one reported for it is being moved to', async () => {
      configure('198.51.100.133');
      await holding('198.51.100.133:16127');
      sinon.stub(benchmarkService, 'getBenchmarks').resolves({ status: 'success', data: { ipaddress: '198.51.100.134:16127' } });
      let release;
      recordedAtSwitch.onFirstCall().callsFake(() => new Promise((resolve) => { release = resolve; }));
      const stop = fluxNetworkHelper.startOwnAddressWatch();
      let switched = false;
      try {
        expect(await fluxNetworkHelper.getLocalSocketAddress({ fresh: true })).to.equal('198.51.100.133:16127');
        expect(fluxNetworkHelper.pendingOwnMove()).to.equal('198.51.100.134:16127');
        await until(() => release, 'the move reaching its record');
        expect(await fluxNetworkHelper.getLocalSocketAddress({ fresh: true }), 'while its rows are carried').to.equal('198.51.100.133:16127');
        release();
        await fluxNetworkHelper.handleOwnAddress('198.51.100.134:16127');
        switched = true;
        expect(fluxNetworkHelper.getKnownLocalSocketAddress()).to.equal('198.51.100.134:16127');
        expect(fluxNetworkHelper.pendingOwnMove()).to.equal(null);
      } finally {
        if (!switched) release?.();
        await stop();
      }
    });

    it('holds a move under way from its report until the network has been told, and says so once each way', async () => {
      configure('198.51.100.171');
      await holding('198.51.100.171:16127');
      sinon.stub(benchmarkService, 'getBenchmarks').resolves({ status: 'success', data: { ipaddress: '198.51.100.172:16127' } });
      const changes = [];
      fluxNetworkHelper.addressSettled.onChange((settled) => changes.push(!settled));
      let told;
      moved.onFirstCall().callsFake(() => new Promise((resolve) => { told = resolve; }));
      const stop = fluxNetworkHelper.startOwnAddressWatch();
      try {
        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        expect(fluxNetworkHelper.ownMoveUnderway(), 'once reported').to.equal(true);
        await until(() => told, 'the move being told');
        expect(fluxNetworkHelper.getKnownLocalSocketAddress(), 'fixture: it has switched').to.equal('198.51.100.172:16127');
        expect(fluxNetworkHelper.ownMoveUnderway(), 'switched and not yet told').to.equal(true);
        told();
        await fluxNetworkHelper.handleOwnAddress('198.51.100.172:16127');
        expect(fluxNetworkHelper.ownMoveUnderway(), 'told').to.equal(false);
        expect(changes).to.deep.equal([true, false]);
      } finally {
        told?.();
        await stop();
      }
    });

    it('keeps a move under way when a pass of an earlier move ends while the next is reported', async () => {
      configure('198.51.100.173');
      await holding('198.51.100.173:16127');
      const report = sinon.stub(benchmarkService, 'getBenchmarks').resolves({ status: 'success', data: { ipaddress: '198.51.100.174:16127' } });
      let told;
      moved.onFirstCall().callsFake(() => new Promise((resolve) => { told = resolve; }));
      const stop = fluxNetworkHelper.startOwnAddressWatch();
      try {
        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        await until(() => told, 'the first move being told');
        report.resolves({ status: 'success', data: { ipaddress: '198.51.100.175:16127' } });
        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        const changes = [];
        fluxNetworkHelper.addressSettled.onChange((settled) => changes.push(!settled));
        told();
        await fluxNetworkHelper.handleOwnAddress('198.51.100.175:16127');
        expect(moved.callCount, 'fixture: both moves were told').to.equal(2);
        expect(changes, 'one end, after the second move').to.deep.equal([false]);
      } finally {
        told?.();
        await stop();
      }
    });

    it('hands a reported move to the watch once, however often it is read while under way', async () => {
      configure('198.51.100.178');
      await holding('198.51.100.178:16127');
      sinon.stub(benchmarkService, 'getBenchmarks').resolves({ status: 'success', data: { ipaddress: '198.51.100.179:16127' } });
      // A move that does not settle, so every pass of the watch reaches the reconcile.
      daemonServiceFluxnodeRpcs.createConfirmationTransaction.resolves({ status: 'error' });
      const checkpoint = sinon.stub(fluxEventBus, 'checkpoint').resolves();
      const reconciles = () => checkpoint.getCalls().filter((call) => call.args[0] === fluxEventBus.Checkpoint.OWN_ADDRESS_BEFORE_RECONCILE).length;
      let release;
      recordedAtSwitch.onFirstCall().callsFake(() => new Promise((resolve) => { release = resolve; }));
      const stop = fluxNetworkHelper.startOwnAddressWatch();
      try {
        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        await until(() => release, 'the move reaching its record');
        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        expect(fluxNetworkHelper.pendingOwnMove(), 'fixture: read while under way').to.equal('198.51.100.179:16127');
        release();
        await until(() => fluxNetworkHelper.getKnownLocalSocketAddress() === '198.51.100.179:16127', 'the switch');
      } finally {
        release?.();
        await stop();
      }

      // The report's pass, and the pass of the address change its switch makes.
      expect(reconciles()).to.equal(2);
      expect(fluxNetworkHelper.getKnownLocalSocketAddress()).to.equal('198.51.100.179:16127');
    });

    it('hands a reported move to the watch again on its next report once handling it failed', async () => {
      configure('198.51.100.180');
      await holding('198.51.100.180:16127');
      sinon.stub(benchmarkService, 'getBenchmarks').resolves({ status: 'success', data: { ipaddress: '198.51.100.181:16127' } });
      const failed = sinon.spy(log, 'error');
      recordedAtSwitch.onFirstCall().rejects(new Error('database unavailable'));
      const stop = fluxNetworkHelper.startOwnAddressWatch();
      try {
        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        await until(() => failed.calledWithMatch(/database unavailable/), 'the first pass failing');
        expect(fluxNetworkHelper.getKnownLocalSocketAddress(), 'fixture: not switched').to.equal('198.51.100.180:16127');

        await fluxNetworkHelper.getLocalSocketAddress({ fresh: true });
        await until(() => fluxNetworkHelper.getKnownLocalSocketAddress() === '198.51.100.181:16127', 'the move handed over again', 1000);
      } finally {
        await stop();
      }
      sinon.assert.calledTwice(recordedAtSwitch);
    });

    it('ends a move the network is not told of, once the node has switched', async () => {
      configure('198.51.100.176');
      await holding('198.51.100.176:16127');
      await fluxNetworkHelper.adjustExternalIp('198.51.100.176:16127', '198.51.100.177:16127', { announceMove: false });

      expect(fluxNetworkHelper.getKnownLocalSocketAddress()).to.equal('198.51.100.177:16127');
      expect(fluxNetworkHelper.ownMoveUnderway()).to.equal(false);
    });

    it('takes an IP it has moved away from, reported again, as a move back', async () => {
      configure('198.51.100.136');
      await holding('198.51.100.136:16127', '198.51.100.135:16127');
      sinon.stub(benchmarkService, 'getBenchmarks').resolves({ status: 'success', data: { ipaddress: '198.51.100.135:16127' } });

      expect(await fluxNetworkHelper.getLocalSocketAddress({ fresh: true })).to.equal('198.51.100.136:16127');
      expect(fluxNetworkHelper.pendingOwnMove()).to.equal('198.51.100.135:16127');
    });

    it('takes the API port moving back to one it has moved away from as a move back', async () => {
      configure('198.51.100.141');
      await holding('198.51.100.141:16127', '198.51.100.141:16197');

      await fluxNetworkHelper.followPublicPorts({ apiPort: 16197 }, { apiPort: 16127 });

      expect(fluxNetworkHelper.pendingOwnMove()).to.equal('198.51.100.141:16197');
    });

    it('switches inside the announcement cycle lock', async () => {
      configure('198.51.100.137');
      await holding('198.51.100.137:16127');
      let cycleLocked;
      recordedAtSwitch.callsFake(async () => { cycleLocked = globalState.announceCycle.locked; });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.138:16127');

      expect(cycleLocked).to.equal(true);
      expect(globalState.announceCycle.locked).to.equal(false);
    });

    it('lets no read of the location table straddle the switch', async () => {
      configure('198.51.100.139');
      await holding('198.51.100.139:16127');
      let release;
      recordedAtSwitch.onFirstCall().callsFake(() => new Promise((resolve) => { release = resolve; }));
      const moving = fluxNetworkHelper.handleOwnAddress('198.51.100.140:16127');
      await until(() => release, 'the move reaching its record');

      let readWith = null;
      const reading = fluxNetworkHelper.withSteadyOwnAddress(async (own) => { readWith = own; });
      try {
        await settle();
        expect(readWith, 'a read waits for the switch').to.equal(null);
      } finally {
        release();
        await moving;
      }
      await reading;

      expect(readWith).to.equal('198.51.100.140:16127');
    });
  });

  describe('a move finished across passes', () => {
    const fullRecord = () => records.findOne({ _id: 'own' });
    // A pass of the reconcile: benchmark reports the address the record holds.
    const pass = (address) => fluxNetworkHelper.handleOwnAddress(address);

    it('finishes a move a failing step stopped, counting its IP change once and announcing it once', async () => {
      configure('198.51.100.51');
      await adopt('198.51.100.51:16127');
      fs.writeFile.onFirstCall().rejects(new Error('disk full'));

      await fluxNetworkHelper.handleOwnAddress('198.51.100.52:16127');
      sinon.assert.notCalled(moved);
      await pass('198.51.100.52:16127');

      sinon.assert.calledOnceWithExactly(moved, '198.51.100.51:16127', '198.51.100.52:16127', sinon.match.number);
      sinon.assert.calledWithMatch(fs.writeFile, sinon.match.string, sinon.match(/ipaddress: '198.51.100.52',/));
      expect((await fullRecord()).ipChangeHeights).to.have.lengthOf(1);
    });

    // The geolocation lookup reports no failure of its own: a node still holding
    // its old address's geolocation is not located at the new one.
    it('does not take the move as located while the geolocation is not yet of the new address, and holds the spawner until it is', async () => {
      configure('198.51.100.57');
      await adopt('198.51.100.57:16127');
      daemonServiceFluxnodeRpcs.getFluxNodeStatus.resolves({ status: 'success', data: { ip: '198.51.100.58' } });
      geolocationService.getNodeGeolocation.resolves({ ip: '198.51.100.57' });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.58:16127');

      let own = await fullRecord();
      expect(own.geolocatedAt, 'located at an address the geolocation is not of').to.equal(null);
      expect(own.settledAt, 'settled while not located').to.not.equal(own.movedAt);
      expect(spawnerControl.setMoveDue.lastCall.args, 'the spawner was let go while the move was not located').to.deep.equal([true]);

      geolocationService.getNodeGeolocation.resolves({ ip: '198.51.100.58' });
      await pass('198.51.100.58:16127');

      own = await fullRecord();
      expect(own.geolocatedAt).to.equal(own.movedAt);
      expect(own.settledAt).to.equal(own.movedAt);
      expect(spawnerControl.setMoveDue.lastCall.args).to.deep.equal([false]);
    });

    it('does not take the move as located when the geolocation cannot be read', async () => {
      configure('198.51.100.59');
      await adopt('198.51.100.59:16127');
      geolocationService.getNodeGeolocation.rejects(new Error('no database connection'));

      await fluxNetworkHelper.handleOwnAddress('198.51.100.60:16127');

      expect((await fullRecord()).geolocatedAt).to.equal(null);
      expect(spawnerControl.setMoveDue.lastCall.args).to.deep.equal([true]);
    });

    it('announces a move once when a pass stopped after announcing it, and asks the restart again under the same key', async () => {
      configure('198.51.100.53');
      await adopt('198.51.100.53:16127');
      appQueryService.installedApps.resolves({ status: 'success', data: [{ name: 'keeps', version: 4 }] });
      restarted.onFirstCall().rejects(new Error('reconciler unavailable'));

      await fluxNetworkHelper.handleOwnAddress('198.51.100.54:16127');
      await pass('198.51.100.54:16127');

      sinon.assert.calledOnce(moved);
      sinon.assert.calledTwice(restarted);
      const { movedAt } = await fullRecord();
      expect(restarted.getCalls().map((call) => call.args[2])).to.deep.equal([`ownMove:${movedAt}`, `ownMove:${movedAt}`]);
      expect((await fullRecord()).appsHandledAt).to.equal(movedAt);
    });

    describe('the apps a move handles', () => {
      const STATIC = { name: 'needsfixedip', version: 7, staticip: true };
      const KEEPS = { name: 'keeps', version: 4 };
      const handledAt = async () => (await fullRecord()).appsHandledAt;

      it('handles them on the next pass when the installed apps could not be read', async () => {
        configure('198.51.100.71');
        await adopt('198.51.100.71:16127');
        appQueryService.installedApps.onFirstCall().resolves({ status: 'error', data: { message: 'db unavailable' } });
        appQueryService.installedApps.resolves({ status: 'success', data: [KEEPS] });

        await fluxNetworkHelper.handleOwnAddress('198.51.100.72:16127');
        expect(await handledAt(), 'after the pass that could not read them').to.equal(null);
        sinon.assert.notCalled(restarted);
        await pass('198.51.100.72:16127');

        sinon.assert.calledOnceWithExactly(restarted, [KEEPS], sinon.match.string, `ownMove:${(await fullRecord()).movedAt}`);
        expect(await handledAt()).to.equal((await fullRecord()).movedAt);
      });

      it('removes on a later pass an app whose removal was refused or failed', async () => {
        configure('198.51.100.73');
        await adopt('198.51.100.73:16127');
        appQueryService.installedApps.resolves({ status: 'success', data: [STATIC] });
        const remove = sinon.stub(appUninstaller, 'removeAppLocally');
        remove.onCall(0).resolves(RemovalOutcome.BUSY);
        remove.onCall(1).resolves(RemovalOutcome.FAILED);
        remove.onCall(2).resolves(RemovalOutcome.REMOVED);

        await fluxNetworkHelper.handleOwnAddress('198.51.100.74:16127');
        expect(await handledAt(), 'after a removal refused as busy').to.equal(null);
        await pass('198.51.100.74:16127');
        expect(await handledAt(), 'after a removal that failed').to.equal(null);
        await pass('198.51.100.74:16127');

        sinon.assert.calledThrice(remove);
        expect(await handledAt()).to.equal((await fullRecord()).movedAt);
      });

      it('counts an app already gone as handled', async () => {
        configure('198.51.100.75');
        await adopt('198.51.100.75:16127');
        appQueryService.installedApps.resolves({ status: 'success', data: [STATIC] });
        sinon.stub(appUninstaller, 'removeAppLocally').resolves(RemovalOutcome.NOT_INSTALLED);

        await fluxNetworkHelper.handleOwnAddress('198.51.100.76:16127');

        expect(await handledAt()).to.equal((await fullRecord()).movedAt);
      });

      it('judges on the next pass an app whose enterprise spec could not be decrypted', async () => {
        configure('198.51.100.77');
        await adopt('198.51.100.77:16127');
        const ENTERPRISE = { name: 'sealed', version: 8, enterprise: 'blob' };
        appQueryService.installedApps.resolves({ status: 'success', data: [ENTERPRISE] });
        const decrypt = sinon.stub(enterpriseHelper, 'checkAndDecryptAppSpecs');
        decrypt.onFirstCall().rejects(new Error('key not ready'));
        decrypt.resolves({ ...ENTERPRISE, staticip: false });

        await fluxNetworkHelper.handleOwnAddress('198.51.100.78:16127');
        expect(await handledAt(), 'after the pass that could not decrypt it').to.equal(null);
        sinon.assert.notCalled(restarted);
        await pass('198.51.100.78:16127');

        sinon.assert.calledOnceWithExactly(restarted, [ENTERPRISE], sinon.match.string, sinon.match.string);
        expect(await handledAt()).to.equal((await fullRecord()).movedAt);
      });

      it('asks again, under the same key, for a restart that was not asked of every component', async () => {
        configure('198.51.100.79');
        await adopt('198.51.100.79:16127');
        appQueryService.installedApps.resolves({ status: 'success', data: [KEEPS] });
        restarted.onFirstCall().resolves({ asked: 1, components: 2 });
        restarted.onSecondCall().resolves({ asked: 2, components: 2 });

        await fluxNetworkHelper.handleOwnAddress('198.51.100.80:16127');
        expect(await handledAt(), 'after one component of two was asked').to.equal(null);
        await pass('198.51.100.80:16127');

        const { movedAt } = await fullRecord();
        expect(restarted.getCalls().map((call) => call.args[2])).to.deep.equal([`ownMove:${movedAt}`, `ownMove:${movedAt}`]);
        expect(await handledAt()).to.equal(movedAt);
      });

      it('takes a restart that reports nothing as not asked', async () => {
        configure('198.51.100.81');
        await adopt('198.51.100.81:16127');
        appQueryService.installedApps.resolves({ status: 'success', data: [KEEPS] });
        restarted.resolves(undefined);

        await fluxNetworkHelper.handleOwnAddress('198.51.100.82:16127');

        expect(await handledAt()).to.equal(null);
      });

      it('does not settle a move whose apps are not handled, though the chain lists the new address', async () => {
        configure('198.51.100.83');
        await adopt('198.51.100.83:16127');
        daemonServiceFluxnodeRpcs.getFluxNodeStatus.resolves({ status: 'success', data: { ip: '198.51.100.84' } });
        appQueryService.installedApps.onFirstCall().resolves({ status: 'error', data: { message: 'db unavailable' } });
        appQueryService.installedApps.resolves({ status: 'success', data: [KEEPS] });

        await fluxNetworkHelper.handleOwnAddress('198.51.100.84:16127');
        expect((await fullRecord()).settledAt, 'listed at the new address, its apps not yet handled').to.equal(null);
        await pass('198.51.100.84:16127');

        const { movedAt, settledAt } = await fullRecord();
        sinon.assert.calledOnce(restarted);
        expect(settledAt).to.equal(movedAt);
      });
    });

    it('asks again for a refused confirmation, not again for an accepted one, and does nothing once the chain lists the new address', async () => {
      configure('198.51.100.55');
      await adopt('198.51.100.55:16127');
      const confirm = daemonServiceFluxnodeRpcs.createConfirmationTransaction;
      confirm.onFirstCall().resolves({ status: 'error', data: { code: -25, message: 'Benchmark failed to sign new confirmation transaction' } });
      confirm.onSecondCall().resolves({ status: 'success', data: { status: 'Successfully Sent', txid: 'confirmtx' } });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.56:16127');
      await pass('198.51.100.56:16127');
      await pass('198.51.100.56:16127');
      expect(confirm.callCount, 'refused, then accepted, then not asked again').to.equal(2);

      // mined: the chain lists the node there, confirmed after it asked
      daemonServiceFluxnodeRpcs.getFluxNodeStatus.resolves({ status: 'success', data: { ip: '198.51.100.56', last_confirmed_height: 1001 } });
      await pass('198.51.100.56:16127');
      const { movedAt, settledAt } = await fullRecord();
      expect(settledAt).to.equal(movedAt);
      daemonServiceFluxnodeRpcs.getFluxNodeStatus.resetHistory();
      await pass('198.51.100.56:16127');
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.getFluxNodeStatus);
      expect(confirm.callCount).to.equal(2);
    });

    it('decides a move once when a second caller decides it again', async () => {
      configure('198.51.100.61');
      await adopt('198.51.100.61:16127');
      listedHere.resolves(['ranthere']);

      await fluxNetworkHelper.handleOwnAddress('198.51.100.62:16127');
      const { movedAt } = await fullRecord();
      sinon.stub(benchmarkService, 'getBenchmarks').resolves({ status: 'success', data: { ipaddress: '198.51.100.62:16127' } });
      daemonServiceFluxnodeRpcs.getFluxNodeStatus.resolves({ status: 'success', data: { ip: '198.51.100.61:16127' } });
      await fluxNetworkHelper.leaveConfiguredAddress('198.51.100.61:16127', '198.51.100.62:16127');

      expect((await fullRecord()).movedAt).to.equal(movedAt);
      expect((await fullRecord()).ipChangeHeights).to.have.lengthOf(1);
      sinon.assert.calledOnce(moved);
    });

    it('rewrites no configured IP, handles no apps and counts nothing for a move of the port alone', async () => {
      configure('198.51.100.63');
      await adopt('198.51.100.63:16127');
      appQueryService.installedApps.resolves({ status: 'success', data: [{ name: 'stays', version: 4 }] });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.63:16157');

      sinon.assert.notCalled(fs.writeFile);
      sinon.assert.notCalled(restarted);
      expect((await fullRecord()).ipChangeHeights).to.deep.equal([]);
      sinon.assert.calledOnce(moved);
    });
  });

  describe('the limit on IP changes', () => {
    const HEIGHT = 50000;
    const IP_CHANGES = 'IP changes over the limit allowed, one in 20 hours';
    const fullRecord = () => records.findOne({ _id: 'own' });
    // the record once `holds` says it has been written so
    const waitForRecord = async (holds) => {
      for (let i = 0; i < 100; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        if (holds(await fullRecord())) return;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setImmediate(resolve); });
      }
      throw new Error('the record was not written');
    };
    let height;
    let held;
    let stopListening;
    // The chain's height, or 0 while the daemon is not synced to the tip.
    const chainAt = (at) => { height.returns(at); };

    // what a FluxOS restart leaves of the hold: only what the record holds
    const restart = () => {
      fluxNetworkHelper.setIpChangeHold(null);
      nodeDosState.clearStickyDos(nodeDosState.StickyDosOwner.IP_CHANGES);
      nodeDosState.setDosMessage(null);
      nodeDosState.setDosStateValue(0);
    };

    beforeEach(() => {
      height = daemonServiceMiscRpcs.chainHeight;
      chainAt(HEIGHT);
      sinon.stub(appUninstaller, 'removeAppLocally').resolves();
      restart();
      // called with the reason, each time the node is newly held for its IP changes
      held = sinon.spy();
      stopListening = nodeDosState.onStickyDos((owner, reason) => {
        if (owner === nodeDosState.StickyDosOwner.IP_CHANGES) held(reason);
      });
    });

    afterEach(() => {
      stopListening();
      restart();
    });

    it('takes a node out of service, and tells it held, for its second IP change within 2400 blocks', async () => {
      configure('198.51.100.57');
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.57:16127', movedFrom: null, ipChangeHeights: [HEIGHT - 2399] });
      appQueryService.installedApps.resolves({ status: 'success', data: [{ name: 'removed', version: 4 }] });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.58:16127');

      sinon.assert.calledOnceWithExactly(held, IP_CHANGES);
      expect(fluxNetworkHelper.getMaxNumberOfIpChanges()).to.equal(2);
      expect(nodeDosState.getDosMessage()).to.equal(IP_CHANGES);
      const { ipChangeHeights, ipChangeHold } = await fullRecord();
      expect(ipChangeHeights).to.deep.equal([HEIGHT - 2399, HEIGHT]);
      expect(ipChangeHold).to.deep.equal({ fromHeight: HEIGHT });
    });

    // A pass that read the record before the move wrote its change answers after
    // it: the pass the move asks for reads the record after the write.
    it('is out of service when a pass that read the record before the move wrote its change answers after it', async () => {
      configure('198.51.100.57');
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.57:16127', movedFrom: null, ipChangeHeights: [HEIGHT - 2399] });
      let answerStaleRead;
      const staleReadAnswered = new Promise((resolve) => { answerStaleRead = resolve; });
      const { findOne } = Collection.prototype;
      let firstRead = true;
      sinon.stub(Collection.prototype, 'findOne').callsFake(function read(...args) {
        const result = findOne.apply(this, args);
        if (this.collectionName !== config.database.local.collections.ownAddress || !firstRead) return result;
        firstRead = false;
        return staleReadAnswered.then(() => result);
      });

      const stalePass = fluxNetworkHelper.enforceIpChangeHold();
      const moving = fluxNetworkHelper.handleOwnAddress('198.51.100.58:16127');
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      expect((await records.findOne({ _id: 'own' })).ipChangeHeights, 'fixture: the change is written while the earlier pass waits').to.deep.equal([HEIGHT - 2399, HEIGHT]);
      answerStaleRead();
      await Promise.all([stalePass, moving]);

      expect(nodeDosState.isNodeDos()).to.equal(true);
      expect(nodeDosState.getDosMessage()).to.equal(IP_CHANGES);
    });

    describe('a daemon not synced to the chain\'s tip', () => {
      // a daemon behind the tip: the chain's height is not known
      const behind = () => chainAt(0);

      beforeEach(() => {
        appQueryService.installedApps.resolves({ status: 'success', data: [{ name: 'kept', version: 4 }] });
      });

      it('records a change it sees without a height, and judges nothing until the daemon is synced', async () => {
        configure('198.51.100.80');
        await records.insertOne({ _id: 'own', socketAddress: '198.51.100.80:16127', movedFrom: null, ipChangeHeights: [HEIGHT - 100] });
        behind();

        await fluxNetworkHelper.handleOwnAddress('198.51.100.81:16127');

        expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT - 100, null]);
        expect(nodeDosState.isNodeDos()).to.equal(false);
        sinon.assert.notCalled(held);
      });

      it('judges the change once the daemon is synced: out of service, told held once', async () => {
        configure('198.51.100.82');
        await records.insertOne({ _id: 'own', socketAddress: '198.51.100.82:16127', movedFrom: null, ipChangeHeights: [HEIGHT - 100] });
        behind();
        await fluxNetworkHelper.handleOwnAddress('198.51.100.83:16127');

        chainAt(HEIGHT);
        expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);
        await fluxNetworkHelper.enforceIpChangeHold();
        chainAt(HEIGHT + 1);
        await fluxNetworkHelper.enforceIpChangeHold();

        expect(nodeDosState.isNodeDos()).to.equal(true);
        const { ipChangeHeights, ipChangeHold } = await fullRecord();
        expect(ipChangeHeights).to.deep.equal([HEIGHT - 100, HEIGHT]);
        expect(ipChangeHold).to.deep.equal({ fromHeight: HEIGHT });
        sinon.assert.calledOnce(held);
      });

      // A daemon re-syncing from far behind holds a height below the one every
      // change was recorded at, so each would read as recent.
      it('counts no old change while the daemon re-syncs from far behind, nor once it is synced', async () => {
        configure('198.51.100.84');
        await records.insertOne({ _id: 'own', socketAddress: '198.51.100.84:16127', movedFrom: null, ipChangeHeights: [HEIGHT - 2400] });
        behind();

        await fluxNetworkHelper.handleOwnAddress('198.51.100.85:16127');
        expect(await fluxNetworkHelper.enforceIpChangeHold(), 'while re-syncing').to.equal(false);

        chainAt(HEIGHT);
        expect(await fluxNetworkHelper.enforceIpChangeHold(), 'once synced').to.equal(false);
        expect(nodeDosState.isNodeDos()).to.equal(false);
        expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT]);
        sinon.assert.notCalled(held);
      });

      it('holds a node that changes again during its hold for the window from that change', async () => {
        await records.insertOne({
          _id: 'own', socketAddress: '198.51.100.90:16127', movedFrom: '198.51.100.91:16127', ipChangeHeights: [HEIGHT - 100, HEIGHT, HEIGHT + 1500], ipChangeHold: { fromHeight: HEIGHT },
        });

        chainAt(HEIGHT + 1500);
        expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);
        expect((await fullRecord()).ipChangeHold).to.deep.equal({ fromHeight: HEIGHT + 1500 });

        chainAt(HEIGHT + 2400);
        expect(await fluxNetworkHelper.enforceIpChangeHold(), 'released a window after the change that started the hold').to.equal(true);
        expect(nodeDosState.isNodeDos()).to.equal(true);
        sinon.assert.calledOnce(held);

        chainAt(HEIGHT + 3900);
        expect(await fluxNetworkHelper.enforceIpChangeHold(), 'a canary: the window from the last change ends the hold').to.equal(false);
      });

      it('stays out of service while its daemon falls behind during a hold', async () => {
        await records.insertOne({ _id: 'own', socketAddress: '198.51.100.86:16127', movedFrom: '198.51.100.87:16127', ipChangeHold: { fromHeight: HEIGHT - 2399 } });
        expect(await fluxNetworkHelper.enforceIpChangeHold(), 'fixture: held at the tip').to.equal(true);

        behind();
        expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);
        expect(nodeDosState.isNodeDos()).to.equal(true);
        expect((await fullRecord()).ipChangeHold).to.deep.equal({ fromHeight: HEIGHT - 2399 });
      });

      it('judges, after a restart, a change recorded without a height before it', async () => {
        configure('198.51.100.88');
        await records.insertOne({ _id: 'own', socketAddress: '198.51.100.88:16127', movedFrom: null, ipChangeHeights: [HEIGHT - 100] });
        behind();
        await fluxNetworkHelper.handleOwnAddress('198.51.100.89:16127');

        restart();
        chainAt(HEIGHT);
        expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);
        sinon.assert.calledOnce(held);
      });
    });

    describe('a change that takes the node back to the IP it left', () => {
      const HOME = '198.51.100.120:16127';
      const AWAY = '198.51.100.121:16127';
      const THIRD = '198.51.100.122:16127';

      // The node's address goes through each in turn.
      async function goTo(...addresses) {
        for (const address of addresses) {
          // eslint-disable-next-line no-await-in-loop
          await fluxNetworkHelper.handleOwnAddress(address);
        }
      }

      beforeEach(async () => {
        configure('198.51.100.120');
        await records.insertOne({ _id: 'own', socketAddress: HOME, movedFrom: null });
      });

      it('is not counted', async () => {
        await goTo(AWAY, HOME);

        sinon.assert.notCalled(held);
        expect(await fullRecord()).to.deep.include({ socketAddress: HOME, ipChangeHeights: [HEIGHT], ipLeft: null });
      });

      it('is not counted at another port', async () => {
        await goTo(AWAY, '198.51.100.120:16137');

        sinon.assert.notCalled(held);
        expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT]);
      });

      it('is not counted when the port moved meanwhile', async () => {
        await goTo(AWAY, '198.51.100.121:16137', HOME);

        sinon.assert.notCalled(held);
        expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT]);
      });

      it('leaves the next change away counted: the node is held at the second', async () => {
        await goTo(AWAY, HOME);
        sinon.assert.notCalled(held);

        await goTo(AWAY);

        sinon.assert.calledOnceWithExactly(held, IP_CHANGES);
        expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT, HEIGHT]);
      });

      it('is counted when the change away was not the last', async () => {
        await goTo(AWAY, THIRD);

        sinon.assert.calledOnceWithExactly(held, IP_CHANGES);
        expect((await fullRecord()).ipLeft).to.equal('198.51.100.121');
      });

      it('is counted once the change away is out of the window', async () => {
        await records.updateOne({ _id: 'own' }, {
          $set: {
            socketAddress: AWAY, movedFrom: HOME, movedAt: 1, settledAt: 1, ipChanged: true, ipChangeHeights: [HEIGHT - 2400], ipLeft: '198.51.100.120',
          },
        });
        configure('198.51.100.121');

        await goTo(HOME);

        expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT]);
      });

      it('is not counted after a change a release without ipLeft recorded', async () => {
        await records.updateOne({ _id: 'own' }, {
          $set: {
            socketAddress: AWAY, movedFrom: HOME, movedAt: 1, settledAt: 1, ipChanged: true, ipChangeHeights: [HEIGHT - 100],
          },
        });
        configure('198.51.100.121');

        await goTo(HOME);

        sinon.assert.notCalled(held);
        expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT - 100]);
      });
    });

    it('leaves a change just out of the window out', async () => {
      configure('198.51.100.92');
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.92:16127', movedFrom: null, ipChangeHeights: [HEIGHT - 2400] });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.93:16127');

      expect(nodeDosState.isNodeDos()).to.equal(false);
      sinon.assert.notCalled(held);
      expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT]);
    });

    it('tells the node held once however many passes see it over the limit at once', async () => {
      // over the limit with no hold yet: the record a change seen while the
      // daemon was behind leaves once the daemon is synced
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.90:16127', movedFrom: '198.51.100.91:16127', ipChangeHeights: [HEIGHT - 10, null] });
      appQueryService.installedApps.resolves({ status: 'success', data: [{ name: 'once', version: 4 }] });

      await Promise.all([fluxNetworkHelper.enforceIpChangeHold(), fluxNetworkHelper.enforceIpChangeHold(), fluxNetworkHelper.enforceIpChangeHold()]);
      await fluxNetworkHelper.enforceIpChangeHold();

      expect(nodeDosState.isNodeDos()).to.equal(true);
      sinon.assert.calledOnce(held);
    });

    it('counts no IP change made 2400 blocks before', async () => {
      configure('198.51.100.59');
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.59:16127', movedFrom: null, ipChangeHeights: [HEIGHT - 2400] });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.60:16127');

      sinon.assert.notCalled(held);
      expect(nodeDosState.getDosMessage()).to.equal(null);
      const record = await fullRecord();
      expect(record.ipChangeHeights).to.deep.equal([HEIGHT]);
      expect(record.ipChangeHold).to.equal(undefined);
    });

    it('counts no IP change recorded as a time, and drops that record of it', async () => {
      configure('198.51.100.64');
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.64:16127', movedFrom: null, recentIpChanges: [Date.now() - 60 * 1000] });

      await fluxNetworkHelper.handleOwnAddress('198.51.100.65:16127');

      sinon.assert.notCalled(held);
      const record = await fullRecord();
      expect(record.ipChangeHeights).to.deep.equal([HEIGHT]);
      expect(record).to.not.have.property('recentIpChanges');
    });

    describe('once the chain lists the node at the address it moved to', () => {
      let listedHere;

      beforeEach(() => {
        listedHere = new AsyncGate();
        fluxNetworkHelper.holdIpChangesOnceListed(listedHere);
      });

      afterEach(() => {
        fluxNetworkHelper.holdIpChangesOnceListed(null);
      });

      const secondChange = async (from, to) => {
        configure(from);
        await records.insertOne({ _id: 'own', socketAddress: `${from}:16127`, movedFrom: null, ipChangeHeights: [HEIGHT - 2399] });
        await fluxNetworkHelper.handleOwnAddress(`${to}:16127`);
      };

      it('is held in service, so the confirmation there can be signed, until the chain lists it there', async () => {
        await secondChange('198.51.100.70', '198.51.100.71');
        expect((await fullRecord()).ipChangeHold, 'fixture: a hold stands').to.deep.equal({ fromHeight: HEIGHT });
        sinon.assert.notCalled(held);
        expect(nodeDosState.getDosMessage()).to.equal(null);

        listedHere.open('listed at 198.51.100.71:16127');

        sinon.assert.calledOnceWithExactly(held, IP_CHANGES);
        expect(nodeDosState.getDosMessage()).to.equal(IP_CHANGES);
      });

      it('is not taken out of service by the chain listing it at the address it left', async () => {
        listedHere.open('listed at 198.51.100.72:16127');

        await secondChange('198.51.100.72', '198.51.100.73');

        expect(fluxNetworkHelper.getKnownLocalSocketAddress(), 'fixture: the node switched').to.equal('198.51.100.73:16127');
        sinon.assert.notCalled(held);
        expect(nodeDosState.getDosMessage()).to.equal(null);
      });

      it('stays out of service once held, though the chain stops listing it', async () => {
        await secondChange('198.51.100.74', '198.51.100.75');
        listedHere.open('listed at 198.51.100.75:16127');

        listedHere.close('fluxd reports EXPIRED');

        expect(nodeDosState.getDosMessage()).to.equal(IP_CHANGES);
      });

      it('holds a node out at once on a restart once its hold has taken it out of service', async () => {
        await secondChange('198.51.100.76', '198.51.100.77');
        listedHere.open('listed at 198.51.100.77:16127');
        await waitForRecord((record) => record.ipChangeHoldInForceFrom === HEIGHT);
        listedHere.close('starting');

        restart();
        expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);

        expect(nodeDosState.getDosMessage()).to.equal(IP_CHANGES);
      });

      it('waits for its own listing where an earlier hold was in force', async () => {
        await records.insertOne({
          _id: 'own', socketAddress: '198.51.100.78:16127', movedFrom: '198.51.100.79:16127', ipChangeHold: { fromHeight: HEIGHT }, ipChangeHoldInForceFrom: HEIGHT - 100,
        });

        restart();
        expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);

        expect(nodeDosState.getDosMessage()).to.equal(null);
      });
    });

    it('holds the node out of service across a restart until the chain is 2400 blocks past its hold, whatever the clock says', async () => {
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.66:16127', movedFrom: '198.51.100.67:16127', ipChangeHold: { fromHeight: HEIGHT } });
      const clock = sinon.useFakeTimers({ now: Date.now() + 21 * 60 * 60 * 1000, toFake: ['Date', 'hrtime'] });

      restart();
      chainAt(HEIGHT + 2399);
      expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);
      expect(nodeDosState.getDosMessage()).to.equal(IP_CHANGES);
      expect(nodeDosState.isNodeDos(), 'out of service, so no app is placed on it').to.equal(true);

      chainAt(HEIGHT + 2400);
      expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(false);
      expect(nodeDosState.isNodeDos()).to.equal(false);
      clock.restore();
      expect(nodeDosState.getDosMessage()).to.equal(null);
      expect((await fullRecord()).ipChangeHold).to.equal(null);
    });

    it('keeps a hold while no height is known, and starts one recorded before a height was known at the first height known', async () => {
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.68:16127', movedFrom: null, ipChangeHold: { fromHeight: null } });

      chainAt(0);
      expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);
      expect((await fullRecord()).ipChangeHold).to.deep.equal({ fromHeight: null });

      chainAt(HEIGHT);
      expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(true);
      expect((await fullRecord()).ipChangeHold).to.deep.equal({ fromHeight: HEIGHT });

      chainAt(HEIGHT + 2400);
      expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(false);
    });

    it('gives an IP change recorded before a height was known the first height known', async () => {
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.69:16127', movedFrom: null, ipChangeHeights: [null] });

      expect(await fluxNetworkHelper.enforceIpChangeHold()).to.equal(false);

      expect((await fullRecord()).ipChangeHeights).to.deep.equal([HEIGHT]);
    });

    it('holds a node from boot and at each height the daemon reports, until the chain passes the hold', async () => {
      await records.insertOne({ _id: 'own', socketAddress: '198.51.100.70:16127', movedFrom: null, ipChangeHold: { fromHeight: HEIGHT } });
      let reportHeight;
      sinon.stub(daemonServiceMiscRpcs, 'onDaemonHeight').callsFake((listener) => { reportHeight = listener; return () => {}; });

      const stop = fluxNetworkHelper.startIpChangeHoldWatch();
      try {
        await new Promise((resolve) => { setImmediate(resolve); });
        await fluxNetworkHelper.enforceIpChangeHold();
        expect(nodeDosState.getDosMessage(), 'held from boot').to.equal(IP_CHANGES);

        restart();
        await reportHeight(HEIGHT + 1);
        expect(nodeDosState.getDosMessage(), 'held again at a reported height').to.equal(IP_CHANGES);

        chainAt(HEIGHT + 2400);
        await reportHeight(HEIGHT + 2400);
        expect(nodeDosState.getDosMessage(), 'released once the chain passed the hold').to.equal(null);
      } finally {
        stop();
      }
    });
  });

  describe('the collision check', () => {
    beforeEach(() => {
      sinon.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
      sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').returns({ data: { synced: true } });
      sinon.stub(networkStateService, 'isReady').returns(true);
    });

    // This node serves its API at `own`'s port, and FluxBench reports `own`.
    function collateralListedAt(listed, own) {
      globalThis.userconfig.initial.apiport = Number(own.split(':')[1]);
      sinon.stub(benchmarkService, 'getBenchmarks').resolves({ status: 'success', data: { ipaddress: own } });
      sinon.stub(fluxCommunicationUtils, 'deterministicFluxList').resolves([{ ip: listed, collateral: 'C' }]);
      daemonServiceFluxnodeRpcs.getFluxNodeStatus.resolves({ status: 'success', data: { status: 'CONFIRMED', collateral: 'C', ip: listed } });
      sinon.stub(fluxCommunicationUtils, 'socketAddressInFluxList').resolves(false);
    }

    it('leaves a listing at the address this node recorded moving from to the move', async () => {
      configure('198.51.100.8');
      await adopt('198.51.100.8:16157', '198.51.100.8:16127');
      collateralListedAt('198.51.100.8:16127', '198.51.100.8:16157');

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.notCalled(serviceHelper.axiosGet);
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
    });

    it('takes a listing at its own configured IP that nothing answers, where it ran apps, as its move, and adopts the new address', async () => {
      configure('198.51.100.9');
      collateralListedAt('198.51.100.9:16127', '198.51.100.9:16157');
      listedHere.withArgs('198.51.100.9:16127').resolves(['ranthere']);

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.calledOnceWithExactly(moved, '198.51.100.9:16127', '198.51.100.9:16157', sinon.match.number);
      expect(await record()).to.deep.equal({ socketAddress: '198.51.100.9:16157', movedFrom: '198.51.100.9:16127' });
    });

    it('adopts nothing from a listing at its own configured IP that nothing answers, while whether it ran apps there cannot be read', async () => {
      configure('198.51.100.92');
      collateralListedAt('198.51.100.92:16127', '198.51.100.93:16127');
      listedHere.rejects(new Error('db down'));

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.notCalled(moved);
      sinon.assert.notCalled(fs.writeFile);
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      expect(await record()).to.equal(null);
    });

    it('adopts the new address without a move from a listing at its own configured IP that nothing answers, where it ran no apps', async () => {
      configure('198.51.100.25');
      collateralListedAt('198.51.100.25:16127', '198.51.100.26:16127');

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.notCalled(moved);
      sinon.assert.calledOnce(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      sinon.assert.calledWithMatch(fs.writeFile, sinon.match.string, sinon.match(/ipaddress: '198.51.100.26',/));
      expect(await record()).to.deep.equal({ socketAddress: '198.51.100.26:16127', movedFrom: '198.51.100.25:16127' });
    });

    it('leaves the configured address it adopted another beside, once nothing answers there, where it ran no apps', async () => {
      configure('198.51.100.31');
      await adopt('198.51.100.32:16127');
      collateralListedAt('198.51.100.31:16127', '198.51.100.32:16127');

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.notCalled(moved);
      sinon.assert.calledOnce(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      sinon.assert.calledWithMatch(fs.writeFile, sinon.match.string, sinon.match(/ipaddress: '198.51.100.32',/));
      expect(await record()).to.deep.equal({ socketAddress: '198.51.100.32:16127', movedFrom: '198.51.100.31:16127' });
    });

    it('takes over a listing at another machine\'s IP that nothing answers, with a confirmation and no move', async () => {
      configure('198.51.100.27');
      collateralListedAt('198.51.100.28:16127', '198.51.100.27:16127');
      listedHere.resolves(['ranthere']);

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.notCalled(moved);
      sinon.assert.calledOnce(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      sinon.assert.notCalled(fs.writeFile);
    });

    it('takes over nothing when its own address changes while the other address is being judged', async () => {
      configure('198.51.100.71');
      await adopt('198.51.100.71:16127');
      fluxNetworkHelper.setLocalSocketAddress('198.51.100.71:16127');
      collateralListedAt('198.51.100.72:16127', '198.51.100.71:16127');
      serviceHelper.delay.callsFake(async () => {
        benchmarkService.getBenchmarks.resolves({ status: 'success', data: { ipaddress: '198.51.100.73:16127' } });
      });

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.called(serviceHelper.delay);
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      expect(await record()).to.deep.equal({ socketAddress: '198.51.100.71:16127', movedFrom: null });
    });

    it('records no move from its configured address when its own address changes while that one is being judged', async () => {
      configure('198.51.100.74');
      await adopt('198.51.100.75:16127');
      fluxNetworkHelper.setLocalSocketAddress('198.51.100.75:16127');
      collateralListedAt('198.51.100.74:16127', '198.51.100.75:16127');
      serviceHelper.delay.callsFake(async () => {
        benchmarkService.getBenchmarks.resolves({ status: 'success', data: { ipaddress: '198.51.100.76:16127' } });
      });

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.called(serviceHelper.delay);
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      expect(await record()).to.deep.equal({ socketAddress: '198.51.100.75:16127', movedFrom: null });
    });

    it('takes over nothing when the chain lists its collateral somewhere else by the time the address is judged', async () => {
      configure('198.51.100.77');
      collateralListedAt('198.51.100.78:16127', '198.51.100.77:16127');
      serviceHelper.delay.callsFake(async () => {
        daemonServiceFluxnodeRpcs.getFluxNodeStatus.resolves({ status: 'success', data: { status: 'CONFIRMED', collateral: 'C', ip: '198.51.100.79:16127' } });
      });

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.called(serviceHelper.delay);
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
    });

    it('takes over nothing, and waits for nothing, while other work on its own address is in hand', async () => {
      configure('198.51.100.81');
      await records.insertOne({
        _id: 'own', socketAddress: '198.51.100.81:16127', movedFrom: '198.51.100.81:16157', movedAt: 1, ipChanged: false, announce: false,
      });
      fluxNetworkHelper.setLocalSocketAddress('198.51.100.81:16127');
      collateralListedAt('198.51.100.82:16127', '198.51.100.81:16127');
      let finish;
      const held = new Promise((resolve) => { finish = resolve; });
      sinon.stub(fluxEventBus, 'checkpoint').returns(held);
      let working;
      serviceHelper.delay.callsFake(async () => {
        working ??= fluxNetworkHelper.handleOwnAddress('198.51.100.81:16127');
      });

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      expect(working, 'work in hand').to.not.equal(undefined);
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      finish();
      await working;
    });

    it('holds itself out of service while something answers at the address its collateral is listed at', async () => {
      configure('198.51.100.29');
      collateralListedAt('198.51.100.30:16127', '198.51.100.29:16127');
      serviceHelper.axiosGet.resolves({ data: { status: 'success' } });

      await fluxNetworkHelper.checkDeterministicNodesCollisions();

      sinon.assert.notCalled(moved);
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      expect(nodeDosState.getDosStateValue()).to.equal(100);
      nodeDosState.setDosMessage(null);
      nodeDosState.setDosStateValue(0);
    });

    it('takes a listing at the address benchmark now reports for it as its own, while the address it holds is the one before', async () => {
      configure('198.51.100.40');
      await adopt('198.51.100.40:16127');
      fluxNetworkHelper.setLocalSocketAddress('198.51.100.40:16127');
      collateralListedAt('198.51.100.41:16127', '198.51.100.41:16127');
      // this node, answering at its new address
      serviceHelper.axiosGet.withArgs(sinon.match(/198\.51\.100\.41:16127\/flux\/version/)).resolves({ data: { status: 'success' } });

      await fluxNetworkHelper.checkDeterministicNodesCollisions();
      // the move the report started, on the own-address queue
      await fluxNetworkHelper.handleOwnAddress('198.51.100.41:16127');

      expect(nodeDosState.getDosStateValue(), 'this node held out of service by its own new address').to.equal(0);
      expect(fluxNetworkHelper.getKnownLocalSocketAddress(), 'the address it holds').to.equal('198.51.100.41:16127');
      sinon.assert.notCalled(daemonServiceFluxnodeRpcs.createConfirmationTransaction);
      nodeDosState.setDosMessage(null);
      nodeDosState.setDosStateValue(0);
    });
  });
});
