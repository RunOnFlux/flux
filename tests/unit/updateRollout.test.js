const chai = require('chai');
const sinon = require('sinon');
const crypto = require('crypto');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const generalService = require('../../ZelBack/src/services/generalService');
const daemonServiceMiscRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceMiscRpcs');
const daemonServiceBlockchainRpcs = require('../../ZelBack/src/services/daemonService/daemonServiceBlockchainRpcs');
const fluxNetworkHelper = require('../../ZelBack/src/services/fluxNetworkHelper');
const globalState = require('../../ZelBack/src/services/utils/globalState');
const advancedWorkflows = require('../../ZelBack/src/services/appLifecycle/advancedWorkflows');
const upnpd = require('../../ZelBack/src/services/upnpd');
const dockerService = require('../../ZelBack/src/services/dockerService');
const appQueryService = require('../../ZelBack/src/services/appQuery/appQueryService');
const appsRuntimeState = require('../../ZelBack/src/services/appManagement/appsRuntimeState');
const updateRollout = require('../../ZelBack/src/services/appLifecycle/updateRollout');

const { expect } = chai;

const OWN = '10.0.0.1:16127';
const OTHER = '10.0.0.2:16127';
// The update's hash and the half each of OWN and OTHER falls in for it, by sha256(hash + address).
const rankKey = (hash, address) => crypto.createHash('sha256').update(`${hash}${address}`).digest('hex');
const halfFor = (hash) => ([OWN, OTHER].sort((a, b) => rankKey(hash, a).localeCompare(rankKey(hash, b))).indexOf(OWN) % 2);
// An update hash for which this node ranks first, or second, of the two holders.
const hashRanking = (rank) => ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8'].find((hash) => halfFor(hash) === rank);
const SLOT = updateRollout.SLOT_MS_PER_COMPONENT;
// The update's block was stamped at UPDATE_BLOCK_S; the node is ready 5 s later.
const UPDATE_BLOCK_S = 1800000000;
const NOW = UPDATE_BLOCK_S * 1000 + 5000;

describe('updateRollout', () => {
  let height;
  let installed;
  let inForce;
  let locations;
  let applyAppUpdate;
  let checkSynced;
  let getBlock;
  let clock;
  let now;
  // Moves the wall clock and the timers together.
  const advance = (ms) => {
    now += ms;
    clock.tick(ms);
  };

  // Lets every chained evaluation settle.
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  };

  beforeEach(() => {
    now = NOW;
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    sinon.stub(Date, 'now').callsFake(() => now);
    height = 1000;
    installed = { myapp: { hash: 'old' } };
    inForce = { myapp: { hash: 'new', height: 990 } };
    locations = { myapp: [{ ip: OWN }, { ip: OTHER }] };
    updateRollout.clearForTests();
    sinon.stub(daemonServiceMiscRpcs, 'isDaemonSynced').callsFake(() => ({ data: { synced: true, height } }));
    // a block every 30 s, block 990 at UPDATE_BLOCK_S
    getBlock = sinon.stub(daemonServiceBlockchainRpcs, 'getBlock').callsFake(async ({ params }) => (
      { status: 'success', data: { height: params.hashheight, time: UPDATE_BLOCK_S + (params.hashheight - 990) * 30 } }));
    sinon.stub(fluxNetworkHelper, 'getKnownLocalSocketAddress').returns(OWN);
    checkSynced = sinon.stub(generalService, 'checkSynced').resolves(true);
    sinon.stub(upnpd, 'upnpKnown').returns(true);
    sinon.stub(dbHelper, 'databaseConnection').returns({ db: (name) => ({ name }) });
    sinon.stub(dbHelper, 'findOneInDatabase').callsFake(async (db, collection, query) => (
      db.name.includes('local') ? installed[query.name] ?? null : inForce[query.name] ?? null));
    sinon.stub(dbHelper, 'findInDatabase').callsFake(async (db, collection, query) => (
      query.name ? (locations[query.name] ?? []).filter((row) => !query.hash || row.hash === query.hash)
        : Object.keys(installed).map((name) => ({ name }))));
    sinon.stub(appsRuntimeState, 'switchesInProgress').resolves(new Map());
    applyAppUpdate = sinon.stub(advancedWorkflows, 'applyAppUpdate').resolves({ kind: 'ready', changed: 1, gApp: false });
  });

  afterEach(() => {
    updateRollout.clearForTests();
    sinon.restore();
  });

  describe('the slot an update switches in', () => {
    const update = (half, gap, { gApp = false, alone = false } = {}) => ({
      startsAt: 100000, half, gap, gApp, alone,
    });

    it('starts at the update\'s block time for half A and one gap later for half B, when the node is ready by then', () => {
      expect(updateRollout.switchTime(update(0, 3000), 100000)).to.equal(100000);
      expect(updateRollout.switchTime(update(1, 3000), 100000)).to.equal(103000);
    });

    it('is the half\'s first slot after the node is ready, the slots alternating A, B', () => {
      // A: 100000, 106000, 112000 ... B: 103000, 109000, 115000 ...
      expect(updateRollout.switchTime(update(0, 3000), 100001)).to.equal(106000);
      expect(updateRollout.switchTime(update(1, 3000), 104000)).to.equal(109000);
      expect(updateRollout.switchTime(update(1, 3000), 109000)).to.equal(109000);
    });

    it('is the time the node is ready for an app with a primary/standby component', () => {
      expect(updateRollout.switchTime(update(1, 3000, { gApp: true }), 151000)).to.equal(151000);
    });

    it('is the time the node is ready for the app\'s only holder', () => {
      expect(updateRollout.switchTime(update(1, 3000, { alone: true }), 151000)).to.equal(151000);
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

    it('waits, asking nothing at any block, while a volume it shrinks is copied, and books its slot once the copy settles', async () => {
      applyAppUpdate.resolves({ kind: 'copying' });

      await updateRollout.evaluate('myapp');
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'copying', hash: 'new' });
      for (let at = 1001; at < 1100; at += 1) updateRollout.onBlock(at);
      await settle();
      sinon.assert.calledOnce(applyAppUpdate);

      applyAppUpdate.resolves({ kind: 'ready', changed: 1, gApp: false, inPlace: false });
      updateRollout.copySettled('myapp');
      await settle();

      sinon.assert.calledTwice(applyAppUpdate);
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'ready', inPlace: false });
    });

    it('prepares nothing when a copy settles for an app whose update is not waiting on one', async () => {
      await updateRollout.evaluate('myapp');
      applyAppUpdate.resetHistory();

      updateRollout.copySettled('myapp');
      updateRollout.copySettled('other');
      await settle();

      sinon.assert.notCalled(applyAppUpdate);
    });

    it('gives the last pass of a copy what a slot leaves beside the switch', () => {
      expect(updateRollout.lastPassBudgetMs()).to.equal(10000);
    });

    it('settles a change that restarts nothing when it is prepared', async () => {
      applyAppUpdate.resolves({ kind: 'applied' });

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp')).to.equal(null);
    });

    it('books the switch in its half\'s slot from the update block\'s time, a slot per component the update changes', async () => {
      applyAppUpdate.resolves({ kind: 'ready', changed: 2, gApp: false });

      await updateRollout.evaluate('myapp');

      const state = updateRollout.stateOf('myapp');
      const half = halfFor('new');
      expect(state).to.include({
        state: 'ready', half, alone: false, gap: 2 * SLOT, startsAt: UPDATE_BLOCK_S * 1000, readyAt: NOW,
      });
      // half A's first slot began 5 s before it was ready, so A books its next, a cycle of A and B on
      expect(state.switchAt).to.equal(UPDATE_BLOCK_S * 1000 + (half === 0 ? 4 : 2) * SLOT);
    });

    it('switches at once on the app\'s only holder', async () => {
      locations.myapp = [{ ip: OWN }];

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp')).to.include({ alone: true, switchAt: NOW });
    });

    it('asks again on the next block when the update\'s block time cannot be read', async () => {
      getBlock.resolves({ status: 'error', data: { message: 'busy' } });

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp')).to.include({ state: 'waiting', retryAt: 1001 });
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

      expect(updateRollout.stateOf('myapp')).to.include({ switchAt: NOW, half: 0 });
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

    it('evaluates an app again at the next block when its versions could not be read', async () => {
      const answers = dbHelper.findOneInDatabase;
      answers.onFirstCall().rejects(new Error('connection timed out'));
      await updateRollout.evaluate('myapp');
      sinon.assert.notCalled(applyAppUpdate);

      updateRollout.onBlock(height + 1);
      await settle();

      sinon.assert.calledWith(applyAppUpdate, 'myapp', { prepareOnly: true });
      const evaluated = answers.callCount;
      updateRollout.onBlock(height + 2);
      await settle();
      expect(answers.callCount, 'evaluated again once it had been').to.equal(evaluated);
    });

    it('evaluates every installed app again at the next block when they could not be listed', async () => {
      dbHelper.findInDatabase.onFirstCall().rejects(new Error('connection timed out'));
      await updateRollout.evaluateAll();
      sinon.assert.notCalled(applyAppUpdate);

      updateRollout.onBlock(height + 1);
      await settle();

      sinon.assert.calledWith(applyAppUpdate, 'myapp', { prepareOnly: true });
    });

    it('evaluates every installed app', async () => {
      installed.other = { hash: 'old2' };
      inForce.other = { hash: 'new2', height: 991 };

      await updateRollout.evaluateAll();

      sinon.assert.calledWith(applyAppUpdate, 'myapp', { prepareOnly: true });
      sinon.assert.calledWith(applyAppUpdate, 'other', { prepareOnly: true });
    });
  });

  describe('its slot', () => {
    it('switches nothing before the slot, and switches in it', async () => {
      await updateRollout.evaluate('myapp');
      const { switchAt } = updateRollout.stateOf('myapp');
      expect(switchAt, 'canary: the slot is ahead').to.be.above(NOW);
      applyAppUpdate.resetHistory();

      advance(switchAt - NOW - 1);
      await settle();
      sinon.assert.notCalled(applyAppUpdate);
      installed.myapp.hash = 'new';
      advance(1);
      await settle();

      sinon.assert.calledOnceWithExactly(applyAppUpdate, 'myapp');
      expect(updateRollout.stateOf('myapp')).to.equal(null);
    });

    it('switches nothing on a block, however many arrive before its slot', async () => {
      await updateRollout.evaluate('myapp');
      applyAppUpdate.resetHistory();

      for (let h = 1001; h < 1010; h += 1) updateRollout.onBlock(h);
      await settle();

      sinon.assert.notCalled(applyAppUpdate);
    });

    it('books its half\'s next slot, switching nothing, when its time comes past its slot', async () => {
      await updateRollout.evaluate('myapp');
      const { switchAt, gap } = updateRollout.stateOf('myapp');
      applyAppUpdate.resetHistory();
      // the timer runs only once the whole slot has passed
      now = switchAt + gap;
      clock.tick(switchAt - NOW);
      await settle();

      sinon.assert.notCalled(applyAppUpdate);
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'ready', switchAt: switchAt + 2 * gap });
    });

    it('never switches an update a newer one replaced before its slot', async () => {
      await updateRollout.evaluate('myapp');
      const { switchAt } = updateRollout.stateOf('myapp');
      inForce.myapp = { hash: 'newer', height: 1000 };
      await updateRollout.evaluate('myapp');
      applyAppUpdate.resetHistory();

      advance(switchAt - NOW);
      await settle();

      expect(updateRollout.stateOf('myapp')).to.include({ hash: 'newer', state: 'ready' });
      sinon.assert.notCalled(applyAppUpdate);
    });

    it('never switches an update a newer one replaced and is still preparing', async () => {
      await updateRollout.evaluate('myapp');
      const { switchAt } = updateRollout.stateOf('myapp');
      inForce.myapp = { hash: 'newer', height: 1000 };
      checkSynced.resolves(false);
      await updateRollout.evaluate('myapp');
      applyAppUpdate.resetHistory();

      advance(switchAt - NOW);
      await settle();

      expect(updateRollout.stateOf('myapp')).to.include({ hash: 'newer', state: 'waiting' });
      sinon.assert.notCalled(applyAppUpdate);
    });

    it('never switches an update the app reached another way before its slot', async () => {
      await updateRollout.evaluate('myapp');
      const { switchAt } = updateRollout.stateOf('myapp');
      installed.myapp.hash = 'new';
      await updateRollout.evaluate('myapp');
      applyAppUpdate.resetHistory();

      advance(switchAt - NOW);
      await settle();

      expect(updateRollout.stateOf('myapp')).to.equal(null);
      sinon.assert.notCalled(applyAppUpdate);
    });

    it('starts a switch once', async () => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: true });
      let finish;
      applyAppUpdate.withArgs('myapp').returns(new Promise((resolve) => { finish = resolve; }));
      await updateRollout.evaluate('myapp');

      advance(0);
      await updateRollout.evaluate('myapp');
      updateRollout.onBlock(1001);
      await settle();

      expect(applyAppUpdate.getCalls().filter((call) => call.args.length === 1)).to.have.length(1);
      finish({ kind: 'switched' });
    });

    it('books the next slot when the switch finds the app busy', async () => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: false });
      applyAppUpdate.withArgs('myapp').resolves({ kind: 'busy' });
      await updateRollout.evaluate('myapp');
      const { switchAt, gap } = updateRollout.stateOf('myapp');

      advance(switchAt - NOW);
      await settle();

      sinon.assert.calledWithExactly(applyAppUpdate, 'myapp');
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'ready', switchAt: switchAt + 2 * gap });
    });

    it('asks again at the next block, and not before, when the switch of an app with no slot finds it busy', async () => {
      locations.myapp = [{ ip: OWN }];
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: false });
      const switches = applyAppUpdate.withArgs('myapp');
      switches.resolves({ kind: 'busy' });
      const switched = () => applyAppUpdate.getCalls().filter((call) => call.args.length === 1).length;
      await updateRollout.evaluate('myapp');
      advance(0);
      await settle();
      expect(switched()).to.equal(1);
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'waiting', retryAt: height + 1 });

      for (let i = 0; i < 100; i += 1) {
        advance(250);
        // eslint-disable-next-line no-await-in-loop
        await settle();
      }
      expect(switched(), 'switches tried between two blocks').to.equal(1);

      height += 1;
      updateRollout.onBlock(height);
      await settle();
      advance(0);
      await settle();
      expect(switched(), 'switches tried after the next block').to.equal(2);
    });

    describe('that leaves the app out of date', () => {
      const switched = () => applyAppUpdate.getCalls().filter((call) => call.args.length === 1).length;
      // Whatever the switch answers, the app's installed version is what says it was applied.
      const switchAnswers = (answer) => applyAppUpdate.withArgs('myapp').callsFake(async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      });
      // The update's switch, then the block its next is asked at.
      async function failOnce() {
        advance(0);
        await settle();
        const { state, retryAt } = updateRollout.stateOf('myapp');
        expect(state).to.equal('waiting');
        const waited = retryAt - height;
        height = retryAt;
        updateRollout.onBlock(height);
        await settle();
        return waited;
      }

      beforeEach(() => {
        applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: true });
      });

      [
        ['switched, with the app as it was', { kind: 'switched' }],
        ['declined', { kind: 'declined' }],
        ['an error', new Error('docker does not answer')],
      ].forEach(([what, answer]) => {
        it(`waits longer before each next one, at most 64 blocks, when it answers ${what}`, async () => {
          switchAnswers(answer);
          await updateRollout.evaluate('myapp');

          const waits = [];
          for (let i = 0; i < 9; i += 1) {
            // eslint-disable-next-line no-await-in-loop
            waits.push(await failOnce());
          }

          expect(waits).to.deep.equal([1, 2, 4, 8, 16, 32, 64, 64, 64]);
          expect(switched()).to.equal(9);
        });
      });

      it('is not tried again before its block, however long that takes', async () => {
        switchAnswers({ kind: 'switched' });
        await updateRollout.evaluate('myapp');
        advance(0);
        await settle();

        advance(60 * 60 * 1000);
        await settle();

        expect(switched()).to.equal(1);
      });

      it('does not count a switch that found the app busy', async () => {
        switchAnswers({ kind: 'switched' });
        await updateRollout.evaluate('myapp');
        expect(await failOnce()).to.equal(1);
        switchAnswers({ kind: 'busy' });
        expect(await failOnce()).to.equal(1);
        switchAnswers({ kind: 'switched' });
        expect(await failOnce()).to.equal(2);
      });

      it('holds up no newer update', async () => {
        switchAnswers({ kind: 'switched' });
        await updateRollout.evaluate('myapp');
        for (let i = 0; i < 4; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await failOnce();
        }
        advance(0);
        await settle();
        expect(updateRollout.stateOf('myapp').retryAt - height).to.equal(16);

        inForce.myapp = { hash: 'newer', height };
        await updateRollout.evaluate('myapp');
        expect(updateRollout.stateOf('myapp')).to.include({ hash: 'newer', state: 'ready' });
        expect(await failOnce(), 'the newer update\'s own first wait').to.equal(1);
      });

      it('takes up a newer update that came while it switched', async () => {
        applyAppUpdate.withArgs('myapp').callsFake(async () => {
          inForce.myapp = { hash: 'newer', height };
          await updateRollout.evaluate('myapp');
          return { kind: 'switched' };
        });
        await updateRollout.evaluate('myapp');

        advance(0);
        await settle();

        expect(updateRollout.stateOf('myapp')).to.include({ hash: 'newer', state: 'ready' });
      });

      it('is settled once the app is at the update', async () => {
        applyAppUpdate.withArgs('myapp').callsFake(async () => {
          installed.myapp = { hash: 'new' };
          return { kind: 'switched' };
        });
        await updateRollout.evaluate('myapp');

        advance(0);
        await settle();

        expect(updateRollout.stateOf('myapp')).to.equal(null);
      });
    });
  });

  describe('a block at the tip', () => {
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
  });

  describe('a switch that waits for another holder', () => {
    const LATE = hashRanking(1);
    const FIRST = hashRanking(0);
    const switches = () => applyAppUpdate.getCalls().filter((call) => call.args.length === 1).length;

    it('shrinking in place, waits until another holder announces the new version, then switches in its half\'s next slot', async () => {
      inForce.myapp = { hash: LATE, height: 990 };
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({
        kind: 'ready', changed: 1, gApp: false, inPlace: true,
      });
      await updateRollout.evaluate('myapp');
      const { switchAt, gap } = updateRollout.stateOf('myapp');

      advance(switchAt - NOW);
      await settle();
      expect(switches()).to.equal(0);
      expect(updateRollout.stateOf('myapp').state).to.equal('held');
      updateRollout.onBlock(1001);
      await settle();
      expect(switches()).to.equal(0);

      // the announcement comes once its slot is over
      advance(gap);
      await settle();
      locations.myapp = [{ ip: OWN }, { ip: OTHER, hash: LATE }];
      updateRollout.onBlock(1002);
      await settle();
      const booked = updateRollout.stateOf('myapp');
      expect(booked).to.include({ state: 'ready', switchAt: switchAt + 2 * gap });
      expect(switches()).to.equal(0);

      installed.myapp.hash = LATE;
      advance(booked.switchAt - now);
      await settle();
      expect(switches()).to.equal(1);
    });

    it('does not count a holder announcing the old version, or itself', async () => {
      inForce.myapp = { hash: LATE, height: 990 };
      locations.myapp = [{ ip: OWN, hash: LATE }, { ip: OTHER, hash: 'old' }];
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({
        kind: 'ready', changed: 1, gApp: false, inPlace: true,
      });
      await updateRollout.evaluate('myapp');
      advance(updateRollout.stateOf('myapp').switchAt - NOW);
      await settle();

      expect(updateRollout.stateOf('myapp').state).to.equal('held');
    });

    it('shrinking in place as the lowest-ranked holder, goes first without waiting, once both halves\' first slots are over', async () => {
      inForce.myapp = { hash: FIRST, height: 990 };
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({
        kind: 'ready', changed: 1, gApp: false, inPlace: true,
      });
      await updateRollout.evaluate('myapp');
      const { switchAt, startsAt, gap } = updateRollout.stateOf('myapp');
      expect(switchAt, 'canary: its slot is past both halves\' first').to.be.at.least(startsAt + 2 * gap);

      installed.myapp.hash = FIRST;
      advance(switchAt - NOW);
      await settle();

      expect(switches()).to.equal(1);
    });

    it('shrinking in place as the lowest-ranked holder of an app with no slots, waits until both halves\' first slots are over', async () => {
      inForce.myapp = { hash: FIRST, height: 990 };
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({
        kind: 'ready', changed: 1, gApp: true, inPlace: true,
      });
      await updateRollout.evaluate('myapp');
      advance(0);
      await settle();
      const held = updateRollout.stateOf('myapp');
      expect(held.state).to.equal('held');
      expect(switches()).to.equal(0);

      advance(held.startsAt + 2 * held.gap - now - 1);
      updateRollout.onBlock(1001);
      await settle();
      expect(switches()).to.equal(0);

      installed.myapp.hash = FIRST;
      advance(1);
      updateRollout.onBlock(1002);
      await settle();
      advance(0);
      await settle();
      expect(switches()).to.equal(1);
    });

    it('booked after both halves\' first slots, waits for an announcement even when it copies', async () => {
      inForce.myapp = { hash: LATE, height: 990 };
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: false });
      applyAppUpdate.withArgs('myapp').resolves({ kind: 'busy' });
      await updateRollout.evaluate('myapp');
      const first = updateRollout.stateOf('myapp');
      expect(first.switchAt, 'canary: its first slot is within both halves\' first').to.be.below(first.startsAt + 2 * first.gap);

      advance(first.switchAt - NOW);
      await settle();
      expect(switches(), 'canary: busy in its first slot').to.equal(1);
      const rebooked = updateRollout.stateOf('myapp');
      expect(rebooked.switchAt).to.equal(first.switchAt + 2 * first.gap);

      advance(rebooked.switchAt - now);
      await settle();
      expect(switches()).to.equal(1);
      expect(updateRollout.stateOf('myapp').state).to.equal('held');
    });

    it('never waits as the app\'s only holder', async () => {
      inForce.myapp = { hash: LATE, height: 990 };
      locations.myapp = [{ ip: OWN }];
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({
        kind: 'ready', changed: 1, gApp: false, inPlace: true,
      });

      await updateRollout.evaluate('myapp');
      advance(0);
      await settle();

      expect(switches()).to.equal(1);
    });
  });

  describe('the version announced while a switch is over', () => {
    let announce;

    beforeEach(() => {
      announce = sinon.stub();
      updateRollout.setAnnounce(announce);
      installed.myapp = {
        name: 'myapp', hash: 'new', version: 8, compose: [{ name: 'web' }, { name: 'db' }],
      };
      appsRuntimeState.switchesInProgress.resolves(new Map([['myapp', 'old']]));
      sinon.stub(appsRuntimeState, 'setSwitchingFrom').resolves();
      sinon.stub(appQueryService, 'decryptEnterpriseApps').callsFake(async (rows) => ({ readable: rows, unreadable: [] }));
      sinon.stub(dockerService, 'dockerListContainers').resolves([
        { Names: ['/fluxweb_myapp'], State: 'running' },
        { Names: ['/fluxdb_myapp'], State: 'exited' },
      ]);
    });

    it('moves to the new version once every container has started, whether it still runs or not, and is announced', async () => {
      await updateRollout.settleSwitches();

      sinon.assert.calledOnceWithExactly(appsRuntimeState.setSwitchingFrom, 'myapp', null);
      sinon.assert.calledOnce(announce);
    });

    it('stays at the old version while a container has never started', async () => {
      dockerService.dockerListContainers.resolves([
        { Names: ['/fluxweb_myapp'], State: 'running' },
        { Names: ['/fluxdb_myapp'], State: 'created' },
      ]);

      await updateRollout.settleSwitches();
      dockerService.dockerListContainers.resolves([{ Names: ['/fluxweb_myapp'], State: 'running' }]);
      await updateRollout.settleSwitches();

      sinon.assert.notCalled(appsRuntimeState.setSwitchingFrom);
      sinon.assert.notCalled(announce);
    });

    it('stays at the old version while the switch runs', async () => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: true });
      let finish;
      applyAppUpdate.withArgs('myapp').returns(new Promise((resolve) => { finish = resolve; }));
      installed.myapp.hash = 'old';
      await updateRollout.evaluate('myapp');
      advance(0);
      await settle();
      expect(updateRollout.stateOf('myapp').state, 'canary').to.equal('switching');

      await updateRollout.settleSwitches();
      sinon.assert.notCalled(appsRuntimeState.setSwitchingFrom);

      installed.myapp.hash = 'new';
      finish({ kind: 'applied' });
      await settle();
      sinon.assert.calledOnceWithExactly(appsRuntimeState.setSwitchingFrom, 'myapp', null);
    });

    it('is asked again at each block, once a crashed switch\'s containers have been started by the reconciler', async () => {
      dockerService.dockerListContainers.resolves([]);
      updateRollout.onBlock(1001);
      await settle();
      sinon.assert.notCalled(appsRuntimeState.setSwitchingFrom);

      dockerService.dockerListContainers.resolves([
        { Names: ['/fluxweb_myapp'], State: 'running' },
        { Names: ['/fluxdb_myapp'], State: 'running' },
      ]);
      updateRollout.onBlock(1002);
      await settle();
      sinon.assert.calledOnceWithExactly(appsRuntimeState.setSwitchingFrom, 'myapp', null);
    });

    it('ends for an app no longer installed', async () => {
      delete installed.myapp;

      await updateRollout.settleSwitches();

      sinon.assert.calledOnceWithExactly(appsRuntimeState.setSwitchingFrom, 'myapp', null);
    });
  });
});
