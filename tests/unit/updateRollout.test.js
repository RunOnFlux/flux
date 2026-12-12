const chai = require('chai');
const sinon = require('sinon');
const crypto = require('crypto');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const generalService = require('../../ZelBack/src/services/generalService');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const advancedWorkflows = require('../../ZelBack/src/services/appLifecycle/advancedWorkflows');
const upnpd = require('../../ZelBack/src/services/upnpd');
const updateRollout = require('../../ZelBack/src/services/appLifecycle/updateRollout');

const { expect } = chai;

const OWN = '10.0.0.1:16127';
const OTHER = '10.0.0.2:16127';
// The update's hash and the half each of OWN and OTHER falls in for it, by sha256(hash + address).
const rankKey = (hash, address) => crypto.createHash('sha256').update(`${hash}${address}`).digest('hex');
const halfFor = (hash) => ([OWN, OTHER].sort((a, b) => rankKey(hash, a).localeCompare(rankKey(hash, b))).indexOf(OWN) % 2);

describe('updateRollout', () => {
  let height;
  let installed;
  let inForce;
  let locations;
  let applyAppUpdate;
  let checkSynced;

  // Lets every chained evaluation settle.
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  };

  beforeEach(() => {
    height = 1000;
    installed = { myapp: { hash: 'old' } };
    inForce = { myapp: { hash: 'new', height: 990 } };
    locations = { myapp: [{ ip: OWN }, { ip: OTHER }] };
    updateRollout.clearForTests();
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').callsFake(() => ({ data: { synced: true, height } }));
    sinon.stub(fluxNetworkHelper, 'getKnownLocalSocketAddress').returns(OWN);
    checkSynced = sinon.stub(generalService, 'checkSynced').resolves(true);
    sinon.stub(upnpd, 'upnpKnown').returns(true);
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: (name) => ({ name }) });
    sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async (db, collection, query) => (
      db.name.includes('local') ? installed[query.name] ?? null : inForce[query.name] ?? null));
    sinon.stub(dbHelper, 'findInDatabase').callsFake(async (db, collection, query) => (
      query.name ? locations[query.name] ?? [] : Object.keys(installed).map((name) => ({ name }))));
    applyAppUpdate = sinon.stub(advancedWorkflows, 'applyAppUpdate').resolves({ kind: 'ready', changed: 1, gApp: false });
  });

  afterEach(() => {
    updateRollout.clearForTests();
    sinon.restore();
  });

  describe('the slot an update switches in', () => {
    const update = (half, gap, gApp = false) => ({
      height: 100, half, gap, gApp,
    });

    it('is the update\'s block for half A and one gap later for half B, when the node is ready by then', () => {
      expect(updateRollout.switchHeight(update(0, 3), 100)).to.equal(100);
      expect(updateRollout.switchHeight(update(1, 3), 100)).to.equal(103);
    });

    it('is the half\'s first slot after the node is ready, the slots alternating A, B', () => {
      // A: 100, 106, 112 ... B: 103, 109, 115 ...
      expect(updateRollout.switchHeight(update(0, 3), 101)).to.equal(106);
      expect(updateRollout.switchHeight(update(1, 3), 104)).to.equal(109);
      expect(updateRollout.switchHeight(update(1, 3), 109)).to.equal(109);
    });

    it('is the block the node is ready at for an app with a primary/standby component', () => {
      expect(updateRollout.switchHeight(update(1, 3, true), 151)).to.equal(151);
    });
  });

  describe('evaluate', () => {
    it('takes no operation on an app installed at the specification in force', async () => {
      installed.myapp.hash = 'new';

      await updateRollout.evaluate('myapp');

      sinon.assert.notCalled(applyAppUpdate);
    });

    it('takes no operation on an app whose removal is pending', async () => {
      globalState.departingApps.enter('myapp');
      try {
        await updateRollout.evaluate('myapp');
      } finally {
        globalState.departingApps.leave('myapp');
      }

      sinon.assert.notCalled(applyAppUpdate);
    });

    it('prepares the update at once: the node is checked and the images pulled', async () => {
      await updateRollout.evaluate('myapp');

      sinon.assert.calledOnceWithExactly(applyAppUpdate, 'myapp', { prepareOnly: true });
    });

    it('settles a change that restarts nothing when it is prepared', async () => {
      applyAppUpdate.resolves({ kind: 'applied' });

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp')).to.equal(null);
    });

    it('books the switch in its half\'s slot, the gap being the components the update changes', async () => {
      applyAppUpdate.resolves({ kind: 'ready', changed: 2, gApp: false });

      await updateRollout.evaluate('myapp');

      const state = updateRollout.stateOf('myapp');
      const half = halfFor('new');
      // ready from the next block, the first it can act at
      expect(state).to.include({
        state: 'ready', half, gap: 2, readyAt: 1001,
      });
      expect(state.switchAt).to.equal(updateRollout.switchHeight({
        height: 990, half, gap: 2, gApp: false,
      }, 1001));
    });

    it('puts the two holders in different halves', async () => {
      await updateRollout.evaluate('myapp');
      const own = updateRollout.stateOf('myapp').half;
      updateRollout.clearForTests();
      fluxNetworkHelper.getKnownLocalSocketAddress.returns(OTHER);

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp').half).to.equal(1 - own);
    });

    it('ranks itself among the holders when the location table does not list it yet', async () => {
      locations.myapp = [{ ip: OTHER }];

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp').half).to.equal(halfFor('new'));
    });

    it('switches a primary/standby app at once', async () => {
      applyAppUpdate.resolves({ kind: 'ready', changed: 3, gApp: true });

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp')).to.include({ switchAt: 1001, half: 0 });
    });

    it('prepares once for two evaluations of the same update', async () => {
      await Promise.all([updateRollout.evaluate('myapp'), updateRollout.evaluate('myapp')]);

      sinon.assert.calledOnce(applyAppUpdate);
    });

    it('prepares a newer update that arrives before the switch', async () => {
      await updateRollout.evaluate('myapp');
      inForce.myapp = { hash: 'newer', height: 995 };

      await updateRollout.evaluate('myapp');

      sinon.assert.calledTwice(applyAppUpdate);
      expect(updateRollout.stateOf('myapp')).to.include({ hash: 'newer', height: 995 });
    });

    it('defers preparing until the registry has the chain\'s tip', async () => {
      checkSynced.resolves(false);

      await updateRollout.evaluate('myapp');

      sinon.assert.notCalled(applyAppUpdate);
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'waiting', retryAt: 1001 });
    });

    it('defers preparing until the node knows whether it maps its ports through UPnP', async () => {
      upnpd.upnpKnown.returns(false);

      await updateRollout.evaluate('myapp');

      sinon.assert.notCalled(applyAppUpdate);
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'waiting', retryAt: 1001 });
    });

    it('evaluates every installed app', async () => {
      installed.other = { hash: 'old2' };
      inForce.other = { hash: 'new2', height: 991 };

      await updateRollout.evaluateAll();

      sinon.assert.calledWith(applyAppUpdate, 'myapp', { prepareOnly: true });
      sinon.assert.calledWith(applyAppUpdate, 'other', { prepareOnly: true });
    });
  });

  describe('a block at the tip', () => {
    it('switches nothing before the slot, and switches in it', async () => {
      applyAppUpdate.resolves({ kind: 'ready', changed: 1, gApp: false });
      await updateRollout.evaluate('myapp');
      const { switchAt } = updateRollout.stateOf('myapp');
      applyAppUpdate.resetHistory();

      if (switchAt > 1000) {
        updateRollout.onBlock(switchAt - 1);
        await settle();
        sinon.assert.notCalled(applyAppUpdate);
      }
      installed.myapp.hash = 'new';
      updateRollout.onBlock(switchAt);
      await settle();

      sinon.assert.calledOnceWithExactly(applyAppUpdate, 'myapp');
      expect(updateRollout.stateOf('myapp')).to.equal(null);
    });

    it('starts a switch once however many blocks arrive while it runs', async () => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: true });
      await updateRollout.evaluate('myapp');
      let finish;
      applyAppUpdate.withArgs('myapp').returns(new Promise((resolve) => { finish = resolve; }));

      updateRollout.onBlock(1001);
      updateRollout.onBlock(1002);
      await settle();

      expect(applyAppUpdate.getCalls().filter((call) => call.args.length === 1)).to.have.length(1);
      finish({ kind: 'switched' });
    });

    it('books its half\'s next slot, switching nothing, at a block past its slot', async () => {
      applyAppUpdate.resolves({ kind: 'ready', changed: 1, gApp: false });
      await updateRollout.evaluate('myapp');
      const { switchAt, gap } = updateRollout.stateOf('myapp');
      applyAppUpdate.resetHistory();

      updateRollout.onBlock(switchAt + gap);
      await settle();

      sinon.assert.notCalled(applyAppUpdate);
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'ready', switchAt: switchAt + 2 * gap });
    });

    it('asks again later each time an update is declined, at most 64 blocks apart', async () => {
      applyAppUpdate.resolves({ kind: 'declined' });
      await updateRollout.evaluate('myapp');
      const retries = [updateRollout.stateOf('myapp').retryAt];
      for (let i = 0; i < 8; i += 1) {
        height = retries[retries.length - 1];
        updateRollout.onBlock(height);
        // eslint-disable-next-line no-await-in-loop
        await settle();
        retries.push(updateRollout.stateOf('myapp').retryAt);
      }

      const gaps = retries.slice(1).map((at, i) => at - retries[i]);
      expect(gaps).to.deep.equal([2, 4, 8, 16, 32, 64, 64, 64]);
      expect(retries[0]).to.equal(1001);
    });

    it('asks again on the next block when the app is busy', async () => {
      applyAppUpdate.resolves({ kind: 'busy' });

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp')).to.include({ state: 'waiting', retryAt: 1001 });
    });

    it('books the next slot when the switch finds the app busy', async () => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: true });
      applyAppUpdate.withArgs('myapp').resolves({ kind: 'busy' });
      await updateRollout.evaluate('myapp');
      height = 1001;

      updateRollout.onBlock(1001);
      await settle();

      sinon.assert.calledWithExactly(applyAppUpdate, 'myapp');
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'ready', switchAt: 1002 });
    });

    it('prepares again after a switch that left the app out of date', async () => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: true });
      applyAppUpdate.withArgs('myapp').resolves({ kind: 'declined' });
      await updateRollout.evaluate('myapp');

      updateRollout.onBlock(1001);
      await settle();

      sinon.assert.calledTwice(applyAppUpdate.withArgs('myapp', { prepareOnly: true }));
    });
  });
});
