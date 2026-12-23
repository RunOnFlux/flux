const chai = require('chai');
const sinon = require('sinon');

const { expect } = chai;

const { AsyncGate, Edge } = require('../../ZelBack/src/services/utils/asyncGate');

describe('asyncGate tests', () => {
  let clock;

  beforeEach(() => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    clock.restore();
    sinon.restore();
  });

  function recordEdges(gate) {
    const edges = [];
    gate.onEdge((edge, reason) => edges.push([edge, reason]));
    return edges;
  }

  describe('edges', () => {
    it('reports each change once, with its reason', () => {
      const gate = new AsyncGate('peers');
      const edges = recordEdges(gate);

      gate.open('first peer');
      gate.open('second peer');
      gate.close('last peer left');
      gate.close('again');

      expect(edges).to.deep.equal([[Edge.BACK, 'first peer'], [Edge.LOST, 'last peer left']]);
      expect(gate.ready).to.equal(false);
      expect(gate.reason).to.equal('last peer left');
    });

    it('starts open when told to', () => {
      expect(new AsyncGate('clearOfDos', { open: true }).ready).to.equal(true);
      const below = new AsyncGate('below');
      expect(new AsyncGate('above', { below: [below], open: true }).ready).to.equal(false);
    });

    it('reports its first setting as an edge when built unknown, a close included', async () => {
      const gate = new AsyncGate('confirmed', { unknown: true });
      const edges = recordEdges(gate);
      const closed = sinon.spy();
      gate.waitClosed().then(closed);
      await Promise.resolve();
      expect(closed.called, 'closed while unknown').to.equal(false);
      expect(gate.known).to.equal(false);

      gate.close('not confirmed');
      gate.close('still not');
      await Promise.resolve();

      expect(edges).to.deep.equal([[Edge.LOST, 'not confirmed']]);
      expect(closed.calledOnce).to.equal(true);
      expect(gate.known).to.equal(true);
    });

    it('calls onChange with whether it is open, and stops once unsubscribed', () => {
      const gate = new AsyncGate();
      const seen = [];
      const unsubscribe = gate.onChange((open, reason) => seen.push([open, reason]));
      gate.open('a');
      gate.close('b');
      unsubscribe();
      gate.open('c');
      expect(seen).to.deep.equal([[true, 'a'], [false, 'b']]);
    });

    it('reports to every subscriber when one throws', () => {
      const gate = new AsyncGate();
      const after = sinon.spy();
      gate.onEdge(() => { throw new Error('subscriber failed'); });
      gate.onEdge(after);
      gate.open();
      sinon.assert.calledOnceWithExactly(after, Edge.BACK, null);
    });

    it('resolves wait() on opening and waitClosed() on closing', async () => {
      const gate = new AsyncGate();
      const opened = sinon.spy();
      const closed = sinon.spy();
      gate.wait().then(opened);
      await Promise.resolve();
      expect(opened.called).to.equal(false);
      gate.open();
      await Promise.resolve();
      expect(opened.calledOnce).to.equal(true);
      gate.waitClosed().then(closed);
      gate.close();
      await Promise.resolve();
      expect(closed.calledOnce).to.equal(true);
    });
  });

  describe('stacked gates', () => {
    it('closes when a gate below closes, and opens again only on its own open once all below are open', () => {
      const localDatabase = new AsyncGate('localDatabase');
      const appDatabase = new AsyncGate('appDatabase', { below: [localDatabase] });
      const edges = recordEdges(appDatabase);

      expect(appDatabase.open('synced')).to.equal(false);
      localDatabase.open('answered');
      expect(appDatabase.open('synced')).to.equal(true);

      localDatabase.close('call not answered');
      expect(appDatabase.ready).to.equal(false);
      expect(appDatabase.reason).to.equal('localDatabase lost: call not answered');

      localDatabase.open('answered');
      expect(appDatabase.ready).to.equal(false);
      expect(appDatabase.open('synced again')).to.equal(true);

      expect(edges.map(([edge]) => edge)).to.deep.equal([Edge.BACK, Edge.LOST, Edge.BACK]);
    });
  });

  describe('grace', () => {
    const GRACE_MS = 420000;

    it('confirms a loss once its grace has run out closed, and not before', async () => {
      const gate = new AsyncGate('peers');
      gate.setGrace(GRACE_MS);
      gate.open();
      const edges = recordEdges(gate);

      gate.close('last peer left');
      await clock.tickAsync(GRACE_MS - 1);
      expect(gate.lossConfirmed).to.equal(false);
      await clock.tickAsync(1);
      expect(gate.lossConfirmed).to.equal(true);
      await clock.tickAsync(GRACE_MS * 3);

      expect(edges).to.deep.equal([[Edge.LOST, 'last peer left'], [Edge.LOSS_CONFIRMED, 'last peer left']]);
    });

    it('confirms nothing when it opens inside its grace, and clears a confirmed loss when it opens', async () => {
      const gate = new AsyncGate();
      gate.setGrace(GRACE_MS);
      const edges = recordEdges(gate);

      await clock.tickAsync(GRACE_MS - 1);
      gate.open('first peer');
      await clock.tickAsync(GRACE_MS);
      expect(gate.lossConfirmed).to.equal(false);

      gate.close();
      await clock.tickAsync(GRACE_MS);
      expect(gate.lossConfirmed).to.equal(true);
      gate.open();
      expect(gate.lossConfirmed).to.equal(false);

      expect(edges.map(([edge]) => edge)).to.deep.equal([Edge.BACK, Edge.LOST, Edge.LOSS_CONFIRMED, Edge.BACK]);
    });

    it('starts closed from when it is given, a gate that never opened', async () => {
      const gate = new AsyncGate();
      gate.setGrace(GRACE_MS);
      await clock.tickAsync(GRACE_MS);
      expect(gate.lossConfirmed).to.equal(true);
    });

    it('runs only while its whileOpen gates are open, and forgets the loss when one closes', async () => {
      const confirmed = new AsyncGate('confirmed');
      const peers = new AsyncGate('peers');
      peers.setGrace(GRACE_MS, { whileOpen: [confirmed] });
      const edges = recordEdges(peers);

      await clock.tickAsync(GRACE_MS * 2);
      expect(peers.lossConfirmed, 'no grace runs while the node is not confirmed').to.equal(false);

      confirmed.open();
      await clock.tickAsync(GRACE_MS - 1);
      confirmed.close();
      await clock.tickAsync(GRACE_MS);
      expect(peers.lossConfirmed, 'forgotten inside the grace').to.equal(false);

      confirmed.open();
      await clock.tickAsync(GRACE_MS);
      expect(peers.lossConfirmed).to.equal(true);
      confirmed.close();
      expect(peers.lossConfirmed, 'a confirmed loss is forgotten').to.equal(false);

      expect(edges.map(([edge]) => edge)).to.deep.equal([Edge.LOSS_FORGOTTEN, Edge.LOSS_CONFIRMED, Edge.LOSS_FORGOTTEN]);
    });
  });
});
