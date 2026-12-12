const { expect } = require('chai');
const sinon = require('sinon');
const { EventEmitter } = require('events');
const proxyquire = require('proxyquire').noCallThru();

const MODULE_PATH = '../../ZelBack/src/services/nodeOperators';

const OWN = '1.2.3.4:16127';
const OWN_NODE = { ip: OWN, txhash: 'aa'.repeat(32), outidx: '0' };
const OWN_COLLATERAL = `${'aa'.repeat(32)}:0`;
const FLUX_ID = '1Cpzm1R1s8NCBtMr1aUqwfbXDH67BC3dYv';
const OTHER_ID = '16dNCFf7nR3nx5iwn2RQMBw6KcJXkE3JC1';

function load(overrides = {}) {
  const held = new Map(Object.entries(overrides.held ?? {}));
  const store = {
    held,
    get: sinon.spy(async (identity) => (held.has(identity) ? { message: held.get(identity) } : null)),
    identities: async () => [...held.keys()],
    remove: sinon.spy(async (ids) => {
      ids.forEach((id) => held.delete(id));
      return ids.length;
    }),
    collection: () => ({
      find: (query) => ({
        toArray: async () => [...held.values()]
          .filter((message) => !query.operator || (message.data.operator ?? '').toLowerCase() === query.operator.toLowerCase())
          .map((message) => ({ message })),
      }),
    }),
  };
  const nodes = overrides.nodes ?? { [OWN]: OWN_NODE };
  const setSync = {
    MERGE: { LATEST_WINS: 'latestWins' },
    mongoStore: () => store,
    declare: sinon.spy(),
    offer: sinon.spy(async (set, message, identity) => {
      held.set(identity, message);
      return overrides.offerStores ?? true;
    }),
  };
  const sender = {
    announceToCapablePeers: sinon.spy(async (data) => (overrides.cannotSign ? null : {
      version: 1, timestamp: 1, pubKey: 'k', signature: 's', data,
    })),
  };
  const configEvents = new EventEmitter();
  const listUpdates = [];
  const capabilityListeners = [];
  const state = { confirmed: true, canSend: true, zelid: FLUX_ID };
  const module = proxyquire(MODULE_PATH, {
    config: { database: { appsglobal: { collections: { nodeOperators: 'nodeoperators' } } } },
    '../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
    './dbHelper': { ensureIndexes: sinon.stub().resolves() },
    './setSync': setSync,
    './fluxCommunicationUtils': { verifyBroadcasts: sinon.stub(), VerifyResult: { OK: 'ok' } },
    './fluxCommunicationMessagesSender': sender,
    './fluxNetworkHelper': { getKnownLocalSocketAddress: () => overrides.own ?? OWN },
    './networkStateService': {
      getFluxnodeBySocketAddress: async (address) => nodes[address] ?? null,
      getFluxnodeByCollateral: async (collateral) => Object.values(nodes).find((n) => `${n.txhash}:${Number(n.outidx)}` === collateral) ?? null,
      nodeCount: () => Object.keys(nodes).length,
      onUpdated: (listener) => listUpdates.push(listener),
      isReady: () => false,
    },
    './nodeConfirmationService': {
      isConfirmed: () => state.confirmed,
      canSendMessages: () => state.canSend,
      onMessageCapabilityChange: (listener) => capabilityListeners.push(listener),
    },
    './verificationHelperUtils': { nodeOperatorZelid: () => state.zelid },
    './utils/configManager': configEvents,
    './utils/fluxEventBus': { publish: sinon.stub() },
    './utils/verifyPool': { verify: sinon.stub() },
  });
  return {
    module, store, setSync, sender, state, configEvents, listUpdates, capabilityListeners, nodes,
  };
}

const announcement = (socketAddress, operator, broadcastedAt = 1) => ({
  version: 1,
  timestamp: broadcastedAt,
  pubKey: 'k',
  signature: 's',
  data: {
    type: 'fluxnodeoperator', version: 1, socketAddress, operator, broadcastedAt,
  },
});

const fakeRes = () => {
  const res = { body: null };
  res.json = (body) => { res.body = body; };
  return res;
};

describe('nodeOperators', () => {
  describe('announcing', () => {
    it('announces its operator to the capable peers, once, and keeps it as its own member', async () => {
      const { module, sender, setSync } = load();
      await module.announceIfChanged();
      sinon.assert.calledOnce(sender.announceToCapablePeers);
      const [data, capability] = sender.announceToCapablePeers.firstCall.args;
      expect(capability).to.equal('nodeOperators');
      expect(data).to.include({
        type: 'fluxnodeoperator', version: 1, socketAddress: OWN, operator: FLUX_ID,
      });
      expect(data.broadcastedAt).to.be.a('number');
      sinon.assert.calledWith(setSync.offer, 'nodeOperators', sinon.match.any, OWN_COLLATERAL);

      await module.announceIfChanged();
      sinon.assert.calledOnce(sender.announceToCapablePeers);
    });

    it('announces again when the operator changes, and when it is cleared', async () => {
      const { module, sender, state } = load();
      await module.announceIfChanged();
      state.zelid = OTHER_ID;
      await module.announceIfChanged();
      state.zelid = undefined;
      await module.announceIfChanged();
      expect(sender.announceToCapablePeers.getCalls().map((c) => c.args[0].operator)).to.deep.equal([FLUX_ID, OTHER_ID, null]);
    });

    it('announces no operator for a configured Flux ID that is not one', async () => {
      const { module, sender, state } = load();
      state.zelid = 'not-a-flux-id';
      await module.announceIfChanged();
      expect(sender.announceToCapablePeers.firstCall.args[0].operator).to.equal(null);
    });

    it('announces again when the list shows it at a new address', async () => {
      const moved = '5.6.7.8:16127';
      const { module, sender } = load({
        own: moved,
        nodes: { [moved]: { ...OWN_NODE, ip: moved } },
        held: { [OWN_COLLATERAL]: announcement(OWN, FLUX_ID) },
      });
      await module.announceIfChanged();
      expect(sender.announceToCapablePeers.firstCall.args[0]).to.include({ socketAddress: moved, operator: FLUX_ID });
    });

    it('announces nothing until it can be heard, or while the list does not show it at its address', async () => {
      const unheard = load();
      unheard.state.canSend = false;
      await unheard.module.announceIfChanged();
      sinon.assert.notCalled(unheard.sender.announceToCapablePeers);

      const unlisted = load({ nodes: {} });
      await unlisted.module.announceIfChanged();
      sinon.assert.notCalled(unlisted.sender.announceToCapablePeers);
    });

    it('keeps nothing it could not sign', async () => {
      const { module, setSync } = load({ cannotSign: true });
      await module.announceIfChanged();
      sinon.assert.notCalled(setSync.offer);
    });

    it('meets calls made during a pass with one more pass, and announces what holds at the end', async () => {
      const { module, sender, store } = load();
      const first = module.announceIfChanged();
      module.announceIfChanged();
      module.announceIfChanged();
      await first;
      expect(store.get.callCount).to.equal(2);
      expect(sender.announceToCapablePeers.getCalls().map((c) => c.args[0].operator)).to.deep.equal([FLUX_ID]);
    });

    it('looks again on a config reload, a list update, and when it can be heard', async () => {
      const {
        module, sender, state, configEvents, listUpdates, capabilityListeners,
      } = load();
      await module.start();
      capabilityListeners.forEach((listener) => listener(true));
      await module.announceIfChanged();
      state.zelid = OTHER_ID;
      configEvents.emit('configReloaded', {});
      await module.announceIfChanged();
      state.zelid = undefined;
      listUpdates.forEach((listener) => listener());
      await module.announceIfChanged();
      expect(sender.announceToCapablePeers.getCalls().map((c) => c.args[0].operator)).to.deep.equal([FLUX_ID, OTHER_ID, null]);
    });
  });

  describe('receiving', () => {
    it('offers an announcement under the collateral the list shows at its address', async () => {
      const { module, setSync } = load();
      expect(await module.receive(announcement(OWN, FLUX_ID))).to.equal(true);
      sinon.assert.calledWith(setSync.offer, 'nodeOperators', sinon.match({ data: { operator: FLUX_ID } }), OWN_COLLATERAL);
    });

    it('takes nothing from an address the list does not show, and passes on only what it stored', async () => {
      const { module, setSync } = load();
      expect(await module.receive(announcement('9.9.9.9:16127', FLUX_ID))).to.equal(false);
      sinon.assert.notCalled(setSync.offer);

      const older = load({ offerStores: false });
      expect(await older.module.receive(announcement(OWN, FLUX_ID))).to.equal(false);
    });
  });

  describe('evicting', () => {
    const departed = `${'bb'.repeat(32)}:1`;

    it('deletes the announcements of nodes the list no longer holds', async () => {
      const { module, store } = load({ held: { [OWN_COLLATERAL]: announcement(OWN, FLUX_ID), [departed]: announcement('9.9.9.9:16127', OTHER_ID) } });
      await module.evictDeparted();
      expect([...store.held.keys()]).to.deep.equal([OWN_COLLATERAL]);
    });

    it('judges nobody while this node is not confirmed, or on an empty list', async () => {
      const unconfirmed = load({ held: { [departed]: announcement('9.9.9.9:16127', OTHER_ID) } });
      unconfirmed.state.confirmed = false;
      await unconfirmed.module.evictDeparted();
      sinon.assert.notCalled(unconfirmed.store.remove);

      const emptyList = load({ nodes: {}, held: { [departed]: announcement('9.9.9.9:16127', OTHER_ID) } });
      await emptyList.module.evictDeparted();
      sinon.assert.notCalled(emptyList.store.remove);
    });
  });

  describe('routes', () => {
    it('answers the node at an address through the list', async () => {
      const { module } = load({ held: { [OWN_COLLATERAL]: announcement(OWN, FLUX_ID) } });
      const res = fakeRes();
      await module.getNodeOperatorOfNodeApi({ params: { socketaddress: OWN } }, res);
      expect(res.body.data.data).to.include({ operator: FLUX_ID });

      const none = fakeRes();
      await module.getNodeOperatorOfNodeApi({ params: { socketaddress: '9.9.9.9:16127' } }, none);
      expect(none.body).to.include({ status: 'success', data: null });

      const bad = fakeRes();
      await module.getNodeOperatorOfNodeApi({ params: { socketaddress: 'node.example' } }, bad);
      expect(bad.body.status).to.equal('error');
    });

    it('answers the nodes of a Flux ID, and refuses what is not one', async () => {
      const { module } = load({ held: { [OWN_COLLATERAL]: announcement(OWN, FLUX_ID) } });
      const res = fakeRes();
      await module.getNodesOfOperatorApi({ params: { fluxid: FLUX_ID } }, res);
      expect(res.body.data.map((m) => m.data.socketAddress)).to.deep.equal([OWN]);

      const bad = fakeRes();
      await module.getNodesOfOperatorApi({ params: { fluxid: 'nope' } }, bad);
      expect(bad.body.status).to.equal('error');
    });
  });
});
