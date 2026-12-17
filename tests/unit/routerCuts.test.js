const { expect } = require('chai');
const { EventEmitter } = require('node:events');
const sinon = require('sinon');
const WebSocket = require('ws');
const production = require('../../ZelBack/config/default');
const upnpMappingRecord = require('../../ZelBack/src/services/upnpMappingRecord');
const routerCuts = require('../../ZelBack/src/services/routerCuts');
const { FluxPeerSocket, PEER_SOURCE } = require('../../ZelBack/src/services/utils/FluxPeerSocket');

const ROUTER = { UDN: 'uuid:a', manufacturer: 'Maker', modelName: 'Box' };
const OTHER = { ...ROUTER, UDN: 'uuid:b' };
const API_PORT = 16127;
const CUT = { seen: 'cut', why: null };
const CLEAN = { seen: 'clean', why: null };
const NOTHING = { seen: 'nothing', why: 'too few inbound connections' };

describe('routerCuts tests', () => {
  let recorded;

  beforeEach(async () => {
    recorded = null;
    sinon.stub(upnpMappingRecord, 'cuttingRouter').callsFake(async () => recorded);
    sinon.stub(upnpMappingRecord, 'setCuttingRouter').callsFake(async (router) => { recorded = router; });
    Object.assign(routerCuts.verdict, {
      cuts: null, router: null, strikes: 0, cleans: 0,
    });
    await routerCuts.behind(ROUTER);
  });

  afterEach(() => {
    sinon.restore();
  });

  const countAll = async (...judged) => {
    // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
    for (const one of judged) await routerCuts.count(one);
  };

  describe('the verdict', () => {
    it('is reached at the third cut, and recorded against the router', async () => {
      await countAll(CUT, CUT);
      expect(routerCuts.cutsConnections()).to.equal(false);
      expect(recorded).to.equal(null);

      await countAll(CUT);

      expect(routerCuts.cutsConnections()).to.equal(true);
      expect(recorded).to.equal(routerCuts.identityOf(ROUTER));
    });

    it('is not reached when a clean refresh comes between the cuts', async () => {
      await countAll(CUT, CUT, CLEAN, CUT, CUT);
      expect(routerCuts.cutsConnections()).to.equal(false);
    });

    it('is reached over a refresh that says nothing', async () => {
      await countAll(CUT, CUT, NOTHING, CUT);
      expect(routerCuts.cutsConnections()).to.equal(true);
    });

    it('is never reached from refreshes that say nothing', async () => {
      await countAll(NOTHING, NOTHING, NOTHING, NOTHING);
      expect(routerCuts.verdict.cuts).to.equal(null);
    });

    it('is that the router does not cut, after three clean refreshes, and is not recorded', async () => {
      await countAll(CLEAN, CLEAN, CLEAN);
      expect(routerCuts.verdict.cuts).to.equal(false);
      expect(recorded).to.equal(null);
    });
  });

  describe('the router the node is behind', () => {
    it('is known to cut connections when it is the one recorded', async () => {
      recorded = routerCuts.identityOf(OTHER);
      await routerCuts.behind(OTHER);
      expect(routerCuts.cutsConnections()).to.equal(true);
    });

    it('ends the verdict, and its record, when it is another one', async () => {
      await countAll(CUT, CUT, CUT);
      await routerCuts.behind(OTHER);
      expect(routerCuts.verdict).to.include({ cuts: null, strikes: 0 });
      expect(recorded).to.equal(null);
    });

    it('keeps its strikes while it is the same one', async () => {
      await countAll(CUT, CUT);
      await routerCuts.behind({ ...ROUTER });
      expect(routerCuts.verdict.strikes).to.equal(2);
    });

    it('changes nothing when it does not say who it is', async () => {
      await countAll(CUT, CUT, CUT);
      await routerCuts.behind(null);
      await routerCuts.behind({});
      expect(routerCuts.cutsConnections()).to.equal(true);
    });

    it('is asked of the record again when the database could not be read', async () => {
      recorded = undefined;
      await routerCuts.behind(OTHER);
      recorded = routerCuts.identityOf(OTHER);
      await routerCuts.behind(OTHER);
      expect(routerCuts.cutsConnections()).to.equal(true);
    });
  });

  it('judges a silent peer before it is closed for its silence, as production is configured', () => {
    const { peers, upnp } = production;
    expect(upnp.cutWatch.listenMs + upnp.cutWatch.pingEveryMs).to.be.below(peers.wsPingIntervalMs * peers.wsMaxMissedPongs);
  });

  describe('watching a refresh', () => {
    const LIMITS = {
      listenMs: 300, pingEveryMs: 50, settleMs: 40, recentMs: 150, leastHeard: 3, leastInbound: 4, leastAddresses: 3, leastOutbound: 4,
    };
    let peers;

    beforeEach(() => {
      peers = [];
      [PEER_SOURCE.INBOUND, PEER_SOURCE.DETERMINISTIC].forEach((source, way) => {
        for (let n = 0; n < 5; n += 1) {
          const ws = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN });
          const peer = new FluxPeerSocket(ws, `203.0.${way}.${n + 1}`, '16127', {});
          peer.source = source;
          peers.push(peer);
        }
      });
    });

    const manager = () => ({
      allValues: () => peers,
      pingAll: sinon.spy(() => peers.filter((p) => !p.silent).forEach((p) => p.ws.emit('pong'))),
    });

    // a refresh 350 ms into the watch, after which `cut` peers are never heard
    const watched = async (cut, { protocol = 'TCP', port = API_PORT } = {}) => {
      const watch = routerCuts.watchRefresh(API_PORT, manager(), LIMITS);
      await new Promise((resolve) => { setTimeout(resolve, 350); });
      const sentMs = routerCuts.monotonicMs();
      peers.filter(cut).forEach((p) => { p.silent = true; });
      routerCuts.readded({
        port, protocol, sentMs, answeredMs: sentMs + 5,
      });
      await watch;
    };

    it('counts a strike when the inbound peers fall silent and the outbound ones do not', async () => {
      await watched((p) => p.direction === 'inbound');
      expect(routerCuts.verdict).to.include({ strikes: 1, cleans: 0 });
    });

    it('counts a clean refresh when none does', async () => {
      await watched(() => false);
      expect(routerCuts.verdict).to.include({ strikes: 0, cleans: 1 });
    });

    it('counts nothing when every peer falls silent', async () => {
      await watched(() => true);
      expect(routerCuts.verdict).to.include({ strikes: 0, cleans: 0 });
    });

    it('leaves out peers at private addresses, which use no mapping', async () => {
      peers.filter((p) => p.direction === 'inbound').forEach((p, n) => { p.ip = `192.168.1.${n + 10}`; });
      await watched((p) => p.direction === 'inbound');
      expect(routerCuts.verdict).to.include({ strikes: 0, cleans: 0 });
    });

    it('counts nothing for another port, or the port over UDP', async () => {
      await watched((p) => p.direction === 'inbound', { port: API_PORT + 1 });
      await watched((p) => p.direction === 'inbound', { protocol: 'UDP' });
      expect(routerCuts.verdict).to.include({ strikes: 0, cleans: 0 });
    }).timeout(5000);

    it('pings nobody once the answer is known, or before the router is', async () => {
      const pinged = manager();
      routerCuts.verdict.cuts = false;
      await routerCuts.watchRefresh(API_PORT, pinged);
      Object.assign(routerCuts.verdict, { cuts: null, router: null });
      await routerCuts.watchRefresh(API_PORT, pinged);
      sinon.assert.notCalled(pinged.pingAll);
    });
  });
});
