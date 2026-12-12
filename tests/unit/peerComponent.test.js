// Set NODE_CONFIG_DIR before any requires
process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const axios = require('axios');
const config = require('config');
const peerIdentityService = require('../../ZelBack/src/services/peerIdentityService');
const syncthingService = require('../../ZelBack/src/services/syncthingService');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const {
  PeerComponent, componentStateOnPeers, componentStateOnOtherHolders, peerComponentState, peerUndecided,
  silentPrimaryWaitMs, forgetGone, peersFreedBySilence,
} = require('../../ZelBack/src/services/appMonitoring/peerComponent');

describe('peerComponent tests', () => {
  const appId = 'fluxw_a';
  const ctx = {
    appIds: [appId], identifier: 'w_a', appName: 'a', liveness: {}, logPrefix: 'test',
  };

  // Each peer answers /apps/heldcomponents with what it holds; a peer given a
  // status answers with that error status instead - alive, and unreadable.
  const peersAnswer = (answers) => sinon.stub(axios, 'get').callsFake((url) => {
    const ip = Object.keys(answers).find((addr) => url.includes(`//${addr}/`));
    const answer = answers[ip];
    if (answer.status) return Promise.reject(Object.assign(new Error(`status ${answer.status}`), { response: { status: answer.status } }));
    return Promise.resolve({ data: { data: answer.held } });
  });

  // Every peer here predates the identity endpoint, and is read unsigned.
  beforeEach(() => {
    sinon.stub(peerIdentityService, 'askSigned').resolves({
      verdict: peerIdentityService.IdentityVerdict.UNVERIFIABLE, status: 404, data: null, mayReadUnsigned: true,
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  // The question a primary returning paused asks, from the election and from
  // the folder monitor alike: what every other holder is doing with it.
  describe('componentStateOnOtherHolders', () => {
    const SELF = '1.1.1.1:16127';
    const asked = () => axios.get.getCalls().map((call) => call.args[0].split('/')[2]).sort();

    it('asks every other holder its locations name, and not this node', async () => {
      peersAnswer({ '2.2.2.2:16127': { held: [] }, '3.3.3.3:16137': { held: [appId] } });
      const read = sinon.stub().resolves([{ ip: SELF }, { ip: '2.2.2.2:16127' }, { ip: '3.3.3.3:16137' }]);

      expect(await componentStateOnOtherHolders(read, SELF, ctx)).to.equal(PeerComponent.RUNNING);
      sinon.assert.calledOnceWithExactly(read, 'a');
      expect(asked()).to.deep.equal(['2.2.2.2:16127', '3.3.3.3:16137']);
    });

    // FDM names a node by IP alone.
    it('asks a node FDM names that no location shares an IP with, and a listed one once, at its recorded address', async () => {
      peersAnswer({ '2.2.2.2:16137': { held: [] }, '4.4.4.4:16127': { held: [] } });
      const read = sinon.stub().resolves([{ ip: SELF }, { ip: '2.2.2.2:16137' }]);

      expect(await componentStateOnOtherHolders(read, SELF, ctx, { also: ['4.4.4.4', '2.2.2.2', '1.1.1.1'] }))
        .to.equal(PeerComponent.NOT_RUNNING);
      expect(asked()).to.deep.equal(['2.2.2.2:16137', '4.4.4.4:16127']);
    });

    it('answers UNKNOWN, asking no one, when the locations cannot be read', async () => {
      const probe = sinon.stub(axios, 'get').rejects(new Error('no peer should be probed'));
      const read = sinon.stub().rejects(new Error('database unavailable'));

      expect(await componentStateOnOtherHolders(read, SELF, ctx, { also: ['4.4.4.4:16127'] })).to.equal(PeerComponent.UNKNOWN);
      sinon.assert.notCalled(probe);
    });
  });

  describe('componentStateOnPeers', () => {
    it('answers NOT_RUNNING with no one to ask, and asks no one', async () => {
      const probe = sinon.stub(axios, 'get').rejects(new Error('no peer should be probed'));

      expect(await componentStateOnPeers([], ctx)).to.equal(PeerComponent.NOT_RUNNING);
      sinon.assert.notCalled(probe);
    });

    it('answers NOT_RUNNING when every peer holds something else', async () => {
      peersAnswer({ '1.1.1.1:16127': { held: ['fluxother_b'] }, '2.2.2.2:16127': { held: [] } });

      const state = await componentStateOnPeers([
        { ip: '1.1.1.1:16127', label: 'index 0' }, { ip: '2.2.2.2:16127', label: 'index 1' },
      ], ctx);

      expect(state).to.equal(PeerComponent.NOT_RUNNING);
    });

    it('answers RUNNING when one peer holds it, whatever the others answer', async () => {
      peersAnswer({ '1.1.1.1:16127': { status: 500 }, '2.2.2.2:16127': { held: [appId] } });

      const state = await componentStateOnPeers([
        { ip: '1.1.1.1:16127', label: 'index 0' }, { ip: '2.2.2.2:16127', label: 'index 1' },
      ], ctx);

      expect(state).to.equal(PeerComponent.RUNNING);
    });

    it('answers UNKNOWN when one peer cannot be ruled out and none holds it', async () => {
      peersAnswer({ '1.1.1.1:16127': { held: [] }, '2.2.2.2:16127': { status: 500 } });

      const state = await componentStateOnPeers([
        { ip: '1.1.1.1:16127', label: 'index 0' }, { ip: '2.2.2.2:16127', label: 'index 1' },
      ], ctx);

      expect(state).to.equal(PeerComponent.UNKNOWN);
    });
  });

  // An app with more than one g: component is held by the node that holds any of
  // them: its primary runs them together.
  describe('an app with more than one g: component', () => {
    const appIds = ['fluxdb_a', 'fluxweb_a'];
    const appCtx = {
      appIds, identifier: 'db_a', appName: 'a', logPrefix: 'test', label: 'peer',
      liveness: { localConnectivity: () => ({ connected: true }) },
    };
    const PEER = '2.2.2.2:16127';

    it('reads a peer holding only a later g: component as holding the app', async () => {
      peersAnswer({ [PEER]: { held: ['fluxweb_a'] } });

      expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.RUNNING);
    });

    it('reads a peer holding none of them as not holding the app', async () => {
      peersAnswer({ [PEER]: { held: ['fluxweb_b', 'fluxother_a'] } });

      expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.NOT_RUNNING);
    });

    // A whole-name match, as for one component: another app whose component
    // names merely contain these must not read as this app.
    it('does not read a longer container name as one of the app\'s', async () => {
      peersAnswer({ [PEER]: { held: ['fluxweb_a2', 'fluxdb_ab'] } });

      expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.NOT_RUNNING);
    });

    // A 503 to the signed question is the peer saying it cannot answer yet:
    // nothing it says unsigned stands in for that answer.
    it('does not free the app while a peer answers that it cannot say yet what it holds', async () => {
      peerIdentityService.askSigned.resolves({
        verdict: peerIdentityService.IdentityVerdict.UNVERIFIABLE, status: 503, data: null, mayReadUnsigned: true,
      });
      peersAnswer({ [PEER]: { held: [] } });

      expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
    });

    it('reads a peer out of service as holding nothing, asking it nothing more', async () => {
      peerIdentityService.askSigned.resolves({
        verdict: peerIdentityService.IdentityVerdict.UNVERIFIABLE, status: 403, data: null, mayReadUnsigned: false,
      });
      peersAnswer({ [PEER]: { held: ['fluxdb_a'] } });

      expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.NOT_RUNNING);
      sinon.assert.notCalled(axios.get);
    });

    describe('a peer that does not answer', () => {
      // This node's syncthing saw the peer after it started, and holds no live
      // connection to it for whichever folders the test names.
      const evidence = (connectedFolders) => {
        sinon.stub(axios, 'get').rejects(new Error('connect ECONNREFUSED'));
        sinon.stub(syncthingService, 'getConfigDevices').resolves([{ name: PEER, deviceID: 'PEERDEVICE' }]);
        sinon.stub(syncthingService, 'getDbCompletion').callsFake(async ({ folder }) => ({
          remoteState: connectedFolders.includes(folder) ? 'valid' : 'notSharing',
        }));
        sinon.stub(syncthingService, 'getDeviceStats').resolves({ PEERDEVICE: { lastSeen: '2026-10-16T10:00:00Z' } });
        sinon.stub(syncthingService, 'getSystemStatus').resolves({ startTime: '2026-10-16T09:00:00Z' });
        sinon.stub(registryManager, 'shuttingDownNodes').resolves([]);
      };

      beforeEach(() => {
        globalState.syncthingDevicesIDCache.clear();
        forgetGone();
      });

      // Found gone, then found gone again once the wait has passed.
      async function goneTwice(finding) {
        const clock = sinon.useFakeTimers({ now: Date.parse('2026-12-11T10:00:00Z'), toFake: ['Date'] });
        sinon.stub(fluxNetworkHelper, 'peersFindAt').resolves(finding);
        const first = await peerComponentState(PEER, appCtx);
        clock.tick(silentPrimaryWaitMs());
        const second = await peerComponentState(PEER, appCtx);
        return { first, second };
      }

      it('frees the app once its connection has been gone for every g: folder for the wait, and no other node reaches the peer', async () => {
        evidence([]);

        const { first, second } = await goneTwice(fluxNetworkHelper.PeerFinding.NOTHING);

        expect(first, 'freed before a cut-off primary has fenced').to.equal(PeerComponent.UNKNOWN);
        expect(second).to.equal(PeerComponent.NOT_RUNNING);
      });

      it('does not free the app while other nodes still reach the peer', async () => {
        evidence([]);

        const { second } = await goneTwice(fluxNetworkHelper.PeerFinding.REACHED);

        expect(second).to.equal(PeerComponent.UNKNOWN);
      });

      // A small fleet has too few other nodes to answer; the wait alone keeps a
      // cut-off primary from running beside this one.
      it('frees the app past the wait when too few other nodes answer to say', async () => {
        evidence([]);

        const { second } = await goneTwice(fluxNetworkHelper.PeerFinding.UNKNOWN);

        expect(second).to.equal(PeerComponent.NOT_RUNNING);
      });

      it('does not free the app one moment before the wait has passed', async () => {
        evidence([]);
        const clock = sinon.useFakeTimers({ now: Date.parse('2026-12-11T10:00:00Z'), toFake: ['Date'] });
        sinon.stub(fluxNetworkHelper, 'peersFindAt').resolves(fluxNetworkHelper.PeerFinding.NOTHING);

        await peerComponentState(PEER, appCtx);
        clock.tick(silentPrimaryWaitMs() - 1);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });

      it('counts the wait again from a connection that came back and went', async () => {
        sinon.stub(axios, 'get').rejects(new Error('connect ECONNREFUSED'));
        sinon.stub(syncthingService, 'getConfigDevices').resolves([{ name: PEER, deviceID: 'PEERDEVICE' }]);
        const connected = { now: false };
        sinon.stub(syncthingService, 'getDbCompletion').callsFake(async () => ({ remoteState: connected.now ? 'valid' : 'notSharing' }));
        sinon.stub(syncthingService, 'getDeviceStats').resolves({ PEERDEVICE: { lastSeen: '2026-10-16T10:00:00Z' } });
        sinon.stub(syncthingService, 'getSystemStatus').resolves({ startTime: '2026-10-16T09:00:00Z' });
        sinon.stub(registryManager, 'shuttingDownNodes').resolves([]);
        const clock = sinon.useFakeTimers({ now: Date.parse('2026-12-11T10:00:00Z'), toFake: ['Date'] });
        sinon.stub(fluxNetworkHelper, 'peersFindAt').resolves(fluxNetworkHelper.PeerFinding.NOTHING);

        await peerComponentState(PEER, appCtx);
        clock.tick(silentPrimaryWaitMs() - 1000);
        connected.now = true;
        await peerComponentState(PEER, appCtx);
        connected.now = false;
        clock.tick(1000);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });

      it('no longer counts a peer free by its silence once it answers in its own words', async () => {
        evidence([]);
        const { second } = await goneTwice(fluxNetworkHelper.PeerFinding.NOTHING);
        expect(second).to.equal(PeerComponent.NOT_RUNNING);
        expect(peersFreedBySilence(appCtx.identifier)).to.deep.equal([PEER]);

        peerIdentityService.askSigned.resolves({ verdict: peerIdentityService.IdentityVerdict.VERIFIED, answer: { held: [] } });
        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.NOT_RUNNING);

        expect(peersFreedBySilence(appCtx.identifier)).to.deep.equal([]);
      });

      it('waits twice the time a node takes to lose its peer set', () => {
        expect(silentPrimaryWaitMs()).to.equal(2 * config.peers.wsPingIntervalMs * (config.peers.wsMaxMissedPongs + 1));
      });

      // Canary for the test above: the same peer with one folder still connected
      // is one that may still be writing it.
      it('does not free the app while one g: folder is still connected to it', async () => {
        evidence(['fluxweb_a']);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });

      it('does not free the app while the anchor\'s folder is still connected to it', async () => {
        evidence(['fluxdb_a']);

        expect(await peerComponentState(PEER, appCtx)).to.equal(PeerComponent.UNKNOWN);
      });
    });

    describe('peerUndecided', () => {
      const answers = (decided) => {
        peerIdentityService.askSigned.resolves({
          verdict: peerIdentityService.IdentityVerdict.VERIFIED, answer: { held: decided, decided },
        });
      };

      it('reads a peer that has decided any of them as decided', async () => {
        answers(['fluxweb_a']);

        expect(await peerUndecided(PEER, appCtx)).to.equal(false);
      });

      it('reads a peer that has decided none of them as undecided', async () => {
        answers(['fluxweb_b']);

        expect(await peerUndecided(PEER, appCtx)).to.equal(true);
      });
    });
  });
});
