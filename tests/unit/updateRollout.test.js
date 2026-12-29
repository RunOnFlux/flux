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
const handbackTurns = require('../../ZelBack/src/services/utils/handbackTurns');
const updatePeers = require('../../ZelBack/src/services/appLifecycle/updatePeers');
const updateRollout = require('../../ZelBack/src/services/appLifecycle/updateRollout');
const appTurns = require('../../ZelBack/src/services/appNeighbours/appTurns');
const neighbourMesh = require('../../ZelBack/src/services/appNeighbours/neighbourMesh');

const { expect } = chai;

const OWN = '10.0.0.1:16127';
const OTHER = '10.0.0.2:16127';
const THIRD = '10.0.0.3:16127';
// The group OWN falls in for an update among two holders, OWN and OTHER, by sha256(hash + address):
// two holders are two groups of one.
const rankKey = (hash, address) => crypto.createHash('sha256').update(`${hash}${address}`).digest('hex');
const groupFor = (hash) => ([OWN, OTHER].sort((a, b) => rankKey(hash, a).localeCompare(rankKey(hash, b))).indexOf(OWN) % 2);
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
  // what this node told its peers it is doing, per app
  let intents;
  // each other holder's answer, by address; one not here does not answer
  let peers;
  let askHolders;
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
    intents = {};
    sinon.stub(appsRuntimeState, 'setUpdateIntent').callsFake(async (appName, doing) => { intents[appName] = doing; });
    sinon.stub(appsRuntimeState, 'updateIntent').callsFake(async (appName) => ({ doing: intents[appName] ?? null, down: false }));
    peers = { [OTHER]: { doing: null, down: false } };
    askHolders = sinon.stub(updatePeers, 'askHolders').callsFake(async (appName) => (locations[appName] ?? [])
      .filter((row) => row.ip !== OWN)
      .map((row) => ({ ip: row.ip, ...(peers[row.ip] ?? { unanswered: true }) })));
    applyAppUpdate = sinon.stub(advancedWorkflows, 'applyAppUpdate').resolves({ kind: 'ready', changed: 1, gApp: false });
  });

  afterEach(() => {
    updateRollout.clearForTests();
    sinon.restore();
  });

  describe('how many groups an update deals an app\'s holders into', () => {
    // n holders: groups of at most max(1, floor((n - 1) / 2)), a minority of them
    [[1, 1], [2, 2], [3, 3], [4, 4], [5, 3], [6, 3], [7, 3], [9, 3], [10, 3], [20, 3]].forEach(([holders, groups]) => {
      it(`deals ${holders} holders into ${groups}`, () => {
        expect(updateRollout.groupsOf(holders)).to.equal(groups);
        expect(Math.ceil(holders / groups), 'the largest group').to.be.at.most(Math.max(1, Math.floor((holders - 1) / 2)));
      });
    });
  });

  describe('the most of an app\'s holders an update takes down at once', () => {
    [[1, 1], [2, 1], [3, 1], [4, 1], [5, 2], [6, 2], [7, 3], [100, 49]].forEach(([holders, most]) => {
      it(`is ${most} of ${holders}`, () => {
        expect(updateRollout.mostDown(holders)).to.equal(most);
      });
    });
  });

  describe('the slot an update switches in', () => {
    const update = (group, gap, { groups = 2, gApp = false, alone = false } = {}) => ({
      startsAt: 100000, group, groups, gap, gApp, alone,
    });

    it('starts at the update\'s block time for the first group and a gap later for each next one, when the node is ready by then', () => {
      expect(updateRollout.switchTime(update(0, 3000, { groups: 3 }), 100000)).to.equal(100000);
      expect(updateRollout.switchTime(update(1, 3000, { groups: 3 }), 100000)).to.equal(103000);
      expect(updateRollout.switchTime(update(2, 3000, { groups: 3 }), 100000)).to.equal(106000);
    });

    it('is the group\'s first slot after the node is ready, the slots taking the groups in turn', () => {
      // groups of three: 0 at 100000, 109000 ... 1 at 103000, 112000 ... 2 at 106000, 115000 ...
      expect(updateRollout.switchTime(update(0, 3000, { groups: 3 }), 100001)).to.equal(109000);
      expect(updateRollout.switchTime(update(1, 3000, { groups: 3 }), 104000)).to.equal(112000);
      expect(updateRollout.switchTime(update(2, 3000, { groups: 3 }), 115000)).to.equal(115000);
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

    it('books the switch in its group\'s slot from the update block\'s time, a slot per component the update changes', async () => {
      applyAppUpdate.resolves({ kind: 'ready', changed: 2, gApp: false });

      await updateRollout.evaluate('myapp');

      const state = updateRollout.stateOf('myapp');
      const group = groupFor('new');
      expect(state).to.include({
        state: 'ready', group, groups: 2, alone: false, gap: 2 * SLOT, startsAt: UPDATE_BLOCK_S * 1000, readyAt: NOW,
      });
      // the first group's first slot began 5 s before it was ready, so it books its next, a cycle of both groups on
      expect(state.switchAt).to.equal(UPDATE_BLOCK_S * 1000 + (group === 0 ? 4 : 2) * SLOT);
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

    it('puts the two holders in different groups', async () => {
      await updateRollout.evaluate('myapp');
      const own = updateRollout.stateOf('myapp').group;
      updateRollout.clearForTests();
      fluxNetworkHelper.getKnownLocalSocketAddress.returns(OTHER);

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp').group).to.equal(1 - own);
    });

    it('puts each of three holders in a group of its own, so one is down at a time', async () => {
      locations.myapp = [{ ip: OWN }, { ip: OTHER }, { ip: THIRD }];
      const placed = [];
      // eslint-disable-next-line no-restricted-syntax
      for (const address of [OWN, OTHER, THIRD]) {
        updateRollout.clearForTests();
        fluxNetworkHelper.getKnownLocalSocketAddress.returns(address);
        // eslint-disable-next-line no-await-in-loop
        await updateRollout.evaluate('myapp');
        placed.push(updateRollout.stateOf('myapp'));
      }

      expect(placed.map(({ groups }) => groups)).to.deep.equal([3, 3, 3]);
      expect(placed.map(({ group }) => group).sort()).to.deep.equal([0, 1, 2]);
      placed.forEach(({ switchAt, startsAt, gap, group }) => {
        expect((switchAt - startsAt) % (3 * gap)).to.equal(group * gap);
      });
    });

    it('ranks itself among the holders when the location table does not list it yet', async () => {
      locations.myapp = [{ ip: OTHER }];

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp').group).to.equal(groupFor('new'));
    });

    it('switches a primary/standby app at once', async () => {
      applyAppUpdate.resolves({ kind: 'ready', changed: 3, gApp: true });

      await updateRollout.evaluate('myapp');

      expect(updateRollout.stateOf('myapp')).to.include({ switchAt: NOW, group: 0 });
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

    it('books its group\'s next slot, switching nothing, when its time comes past its slot', async () => {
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

  describe('a switch asks the app\'s other holders first', () => {
    const switches = () => applyAppUpdate.getCalls().filter((call) => call.args.length === 1).length;
    const ready = async (outcome = {}) => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({
        kind: 'ready', changed: 1, gApp: false, ...outcome,
      });
      await updateRollout.evaluate('myapp');
      return updateRollout.stateOf('myapp');
    };
    const atSwitch = async (booked) => {
      advance(booked.switchAt - now);
      await settle();
    };

    it('records that it is switching before it asks, and goes in its slot when no holder is shrinking', async () => {
      let recordedWhenAsked;
      askHolders.callsFake(async () => {
        recordedWhenAsked = intents.myapp;
        return [{ ip: OTHER, doing: null, down: false }];
      });
      await atSwitch(await ready());

      expect(recordedWhenAsked).to.equal('switching');
      expect(switches()).to.equal(1);
    });

    it('goes to its group\'s next slot while another holder is down shrinking, and clears what it recorded', async () => {
      peers[OTHER] = { doing: 'shrinking', down: true };
      const booked = await ready();
      await atSwitch(booked);

      expect(switches()).to.equal(0);
      expect(intents.myapp).to.equal(null);
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'ready', switchAt: booked.switchAt + 2 * booked.gap });
    });

    it('neither switches nor takes another slot while its holders cannot be asked, and asks again once the database answers', async () => {
      const wasAnswering = globalState.localDatabase.ready;
      globalState.localDatabase.close('no answer');
      try {
        askHolders.onFirstCall().rejects(new Error('server selection timed out'));
        const booked = await ready();
        await atSwitch(booked);
        for (let slot = 0; slot < 4; slot += 1) {
          advance(booked.gap);
          // eslint-disable-next-line no-await-in-loop
          await settle();
        }

        expect(switches(), 'switched without asking').to.equal(0);
        sinon.assert.calledOnce(askHolders);
        expect(intents.myapp, 'its intent kept').to.equal(null);

        globalState.localDatabase.open('answered');
        await settle();
        await atSwitch(updateRollout.stateOf('myapp'));

        sinon.assert.calledTwice(askHolders);
        expect(switches()).to.equal(1);
      } finally {
        if (wasAnswering) globalState.localDatabase.open('answered');
        else globalState.localDatabase.close('as it was');
      }
    });

    it('asks a holder still deciding a shrink once more, and goes if it has backed off', async () => {
      askHolders.onFirstCall().resolves([{ ip: OTHER, doing: 'shrinking', down: false }]);
      askHolders.onSecondCall().resolves([{ ip: OTHER, doing: null, down: false }]);
      await atSwitch(await ready());
      expect(switches()).to.equal(0);

      advance(5000);
      await settle();

      sinon.assert.calledTwice(askHolders);
      expect(switches()).to.equal(1);
    });

    it('goes to its next slot when a holder still deciding a shrink is shrinking when asked again', async () => {
      peers[OTHER] = { doing: 'shrinking', down: false };
      const booked = await ready();
      await atSwitch(booked);
      advance(5000);
      await settle();

      expect(switches()).to.equal(0);
      expect(updateRollout.stateOf('myapp').switchAt).to.equal(booked.switchAt + 2 * booked.gap);
    });

    it('waits for a holder that does not answer for at most three of its slots', async () => {
      delete peers[OTHER];
      let booked = await ready();
      for (let slot = 0; slot < 2; slot += 1) {
        // eslint-disable-next-line no-await-in-loop
        await atSwitch(booked);
        expect(switches(), `slot ${slot}`).to.equal(0);
        booked = updateRollout.stateOf('myapp');
      }
      await atSwitch(booked);

      expect(switches()).to.equal(1);
    });

    it('waits in its group\'s next slot while another of three holders is still switching', async () => {
      locations.myapp = [{ ip: OWN }, { ip: OTHER }, { ip: THIRD }];
      peers[OTHER] = { doing: 'switching', down: true };
      peers[THIRD] = { doing: null, down: false };
      const booked = await ready();
      await atSwitch(booked);

      expect(switches()).to.equal(0);
      expect(intents.myapp).to.equal(null);
      expect(updateRollout.stateOf('myapp').switchAt).to.equal(booked.switchAt + booked.groups * booked.gap);
    });

    it('goes beside one other switching holder of five, two of five being a minority', async () => {
      const others = ['10.0.0.3:16127', '10.0.0.4:16127', '10.0.0.5:16127'];
      locations.myapp = [{ ip: OWN }, { ip: OTHER }, ...others.map((ip) => ({ ip }))];
      peers[OTHER] = { doing: 'switching', down: true };
      others.forEach((ip) => { peers[ip] = { doing: null, down: false }; });
      await atSwitch(await ready());

      expect(switches()).to.equal(1);
    });

    it('waits for holders that stay switching for at most three of its slots', async () => {
      locations.myapp = [{ ip: OWN }, { ip: OTHER }, { ip: THIRD }];
      peers[OTHER] = { doing: 'switching', down: true };
      peers[THIRD] = { doing: null, down: false };
      let booked = await ready();
      for (let slot = 0; slot < 2; slot += 1) {
        // eslint-disable-next-line no-await-in-loop
        await atSwitch(booked);
        expect(switches(), `slot ${slot}`).to.equal(0);
        booked = updateRollout.stateOf('myapp');
      }
      await atSwitch(booked);

      expect(switches()).to.equal(1);
    });

    it('waits for a holder that stays down shrinking for at most three of its slots', async () => {
      peers[OTHER] = { doing: 'shrinking', down: true };
      let booked = await ready();
      for (let slot = 0; slot < 2; slot += 1) {
        // eslint-disable-next-line no-await-in-loop
        await atSwitch(booked);
        expect(switches(), `slot ${slot}`).to.equal(0);
        booked = updateRollout.stateOf('myapp');
      }
      await atSwitch(booked);

      expect(switches()).to.equal(1);
    });

    it('waits for a holder that stays switching and one that does not answer for at most three of its slots together', async () => {
      locations.myapp = [{ ip: OWN }, { ip: OTHER }, { ip: THIRD }];
      peers[OTHER] = { doing: 'switching', down: true };
      delete peers[THIRD];
      let booked = await ready();
      for (let slot = 0; slot < 2; slot += 1) {
        // eslint-disable-next-line no-await-in-loop
        await atSwitch(booked);
        expect(switches(), `slot ${slot}`).to.equal(0);
        booked = updateRollout.stateOf('myapp');
      }
      await atSwitch(booked);

      expect(switches()).to.equal(1);
    });

    it('a shrink in place is booked in a shrink turn this node owns', async () => {
      const booked = await ready({ inPlace: true });
      const turn = (booked.switchAt - booked.startsAt) / (2 * booked.gap);

      expect(Number.isInteger(turn)).to.equal(true);
      expect(handbackTurns.turnOwner([OWN, OTHER], `new:${turn}`)).to.equal(OWN);
    });

    it('a shrink in place records that it is shrinking before it asks, and goes when another holder runs the app with nothing under way', async () => {
      let recordedWhenAsked;
      askHolders.callsFake(async () => {
        recordedWhenAsked = intents.myapp;
        return [{ ip: OTHER, doing: null, down: false }];
      });
      await atSwitch(await ready({ inPlace: true }));

      expect(recordedWhenAsked).to.equal('shrinking');
      expect(switches()).to.equal(1);
    });

    ['switching', 'shrinking'].forEach((doing) => {
      it(`a shrink in place goes to its next turn while another holder is ${doing}, never waiting on it`, async () => {
        peers[OTHER] = { doing, down: false };
        const booked = await ready({ inPlace: true });
        await atSwitch(booked);

        expect(switches()).to.equal(0);
        expect(intents.myapp).to.equal(null);
        const next = updateRollout.stateOf('myapp');
        expect(next.switchAt).to.be.above(booked.switchAt);
        expect(handbackTurns.turnOwner([OWN, OTHER], `new:${(next.switchAt - next.startsAt) / (2 * next.gap)}`)).to.equal(OWN);
      });
    });

    it('a shrink in place goes to its next turn while another holder is down', async () => {
      peers[OTHER] = { doing: null, down: true };
      await atSwitch(await ready({ inPlace: true }));

      expect(switches()).to.equal(0);
    });

    it('a shrink in place waits for holders that do not answer for at most three of its turns', async () => {
      delete peers[OTHER];
      let booked = await ready({ inPlace: true });
      for (let turn = 0; turn < 2; turn += 1) {
        // eslint-disable-next-line no-await-in-loop
        await atSwitch(booked);
        expect(switches(), `turn ${turn}`).to.equal(0);
        expect(intents.myapp, `turn ${turn}`).to.equal(null);
        booked = updateRollout.stateOf('myapp');
        expect(handbackTurns.turnOwner([OWN, OTHER], `new:${(booked.switchAt - booked.startsAt) / (2 * booked.gap)}`), `turn ${turn}`).to.equal(OWN);
      }
      await atSwitch(booked);

      expect(switches()).to.equal(1);
    });

    it('a shrink in place keeps waiting while a holder that answers is down, whatever the others do not answer', async () => {
      locations.myapp = [{ ip: OWN }, { ip: OTHER }, { ip: THIRD }];
      peers[OTHER] = { doing: null, down: true };
      delete peers[THIRD];
      let booked = await ready({ inPlace: true });
      for (let turn = 0; turn < 4; turn += 1) {
        // eslint-disable-next-line no-await-in-loop
        await atSwitch(booked);
        booked = updateRollout.stateOf('myapp');
      }

      expect(switches()).to.equal(0);
    });

    it('asks nobody for a primary/standby app, and switches though another holder does not answer', async () => {
      delete peers[OTHER];
      await atSwitch(await ready({ gApp: true }));

      sinon.assert.notCalled(askHolders);
      expect(switches()).to.equal(1);
    });

    it('asks nobody as the app\'s only holder', async () => {
      locations.myapp = [{ ip: OWN }];
      await atSwitch(await ready({ inPlace: true }));

      sinon.assert.notCalled(askHolders);
      expect(switches()).to.equal(1);
    });

    it('clears what it recorded when its switch never took the app down', async () => {
      applyAppUpdate.withArgs('myapp').resolves({ kind: 'busy' });
      await atSwitch(await ready());

      expect(switches()).to.equal(1);
      expect(intents.myapp).to.equal(null);
    });

    it('at start, clears what a stopped process recorded before evaluating', async () => {
      const cleared = sinon.stub(appsRuntimeState, 'clearIntentsNotSwitching').resolves();

      await updateRollout.start();

      sinon.assert.calledOnce(cleared);
      sinon.assert.callOrder(cleared, applyAppUpdate);
    });
  });

  describe('once app neighbours are in force', () => {
    const switches = () => applyAppUpdate.getCalls().filter((call) => call.args.length === 1).length;
    let decide;
    let goingDown;
    let backUp;
    let announceShrink;

    beforeEach(() => {
      sinon.stub(appTurns, 'inForce').returns(true);
      decide = sinon.stub(appTurns, 'decide').resolves({ go: true, why: 'clear', askAt: NOW + 600000 });
      goingDown = sinon.stub(appTurns, 'goingDown').resolves(true);
      backUp = sinon.stub(appTurns, 'backUp').resolves(1);
      announceShrink = sinon.stub(appTurns, 'announceShrink').resolves(1);
    });

    it('switches in its group\'s turn once a neighbour took its down entry, asking no holder, and says it is up after', async () => {
      await updateRollout.evaluate('myapp');
      advance(0);
      await settle();

      expect(goingDown.args).to.deep.equal([['myapp', 'short', 'new']]);
      expect(switches()).to.equal(1);
      expect(backUp.callCount).to.equal(1);
      expect(askHolders.callCount).to.equal(0);
    });

    it('books its group\'s next turn, switching nothing before it, while its table does not let it go', async () => {
      decide.resolves({ go: false, why: 'the budget is spent', askAt: NOW + 600000 });
      await updateRollout.evaluate('myapp');
      expect(updateRollout.stateOf('myapp').switchAt).to.equal(NOW + 600000);
      advance(599999);
      await settle();
      expect(switches()).to.equal(0);

      decide.resolves({ go: true, why: 'clear', askAt: NOW + 1200000 });
      advance(1);
      await settle();
      expect(switches()).to.equal(1);
    });

    it('does not switch when no neighbour took its down entry, and books its next turn', async () => {
      goingDown.resolves(false);
      decide.onFirstCall().resolves({ go: true, why: 'clear', askAt: NOW + 600000 });
      await updateRollout.evaluate('myapp');
      advance(0);
      await settle();

      expect(switches()).to.equal(0);
      expect(updateRollout.stateOf('myapp')).to.include({ state: 'ready', switchAt: NOW + 600000 });
    });

    it('announces a shrink in place when the update is ready, and decides it as a shrink', async () => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({
        kind: 'ready', changed: 1, gApp: false, inPlace: true,
      });
      await updateRollout.evaluate('myapp');

      expect(announceShrink.args).to.deep.equal([['myapp', 'new']]);
      expect(decide.args[0].slice(0, 3)).to.deep.equal(['myapp', 'shrink', 'new']);
    });

    it('switches an app with a primary/standby component as soon as it is ready, taking no turn', async () => {
      applyAppUpdate.withArgs('myapp', { prepareOnly: true }).resolves({ kind: 'ready', changed: 1, gApp: true });
      await updateRollout.evaluate('myapp');
      advance(0);
      await settle();

      expect(decide.callCount).to.equal(0);
      expect(switches()).to.equal(1);
    });

    it('switches at once on the app\'s only holder, taking no turn', async () => {
      locations.myapp = [{ ip: OWN }];
      await updateRollout.evaluate('myapp');
      advance(0);
      await settle();

      expect(decide.callCount).to.equal(0);
      expect(switches()).to.equal(1);
    });

    it('tells its neighbours it is theirs when an install puts an app on this node, and evaluates its update', async () => {
      const link = sinon.stub(neighbourMesh, 'link').resolves(6);
      await updateRollout.installed('myapp');

      expect(link.args).to.deep.equal([['myapp']]);
      expect(updateRollout.stateOf('myapp')).to.not.equal(null);
    });

    it('at start, tells its neighbours for every installed app that it is theirs', async () => {
      installed = { myapp: { hash: 'new' }, other: { hash: 'x' } };
      inForce = { myapp: { hash: 'new', height: 990 }, other: { hash: 'x', height: 990 } };
      const link = sinon.stub(neighbourMesh, 'link').resolves(6);
      sinon.stub(appsRuntimeState, 'clearIntentsNotSwitching').resolves();
      await updateRollout.start();

      expect(link.args).to.deep.equal([['myapp'], ['other']]);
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
