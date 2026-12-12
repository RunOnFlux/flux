process.env.NODE_CONFIG_DIR = `${process.cwd()}/tests/unit/globalconfig`;

const { expect } = require('chai');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { appsFolder } = require('../../ZelBack/src/services/utils/appConstants');
const volumeReservedNames = require('../../ZelBack/src/services/appSystem/volumeReservedNames');

const VERIFIED = 'verified';
const SELF = '10.0.0.1:16127';
const OLD = '10.0.0.2:16127';
const OTHER = '10.0.0.3:16127';
const LATE = '10.0.0.4:16127';

describe('folderGeneration tests', () => {
  let mod;
  let s;
  let calls;
  let stored;
  let readyIn;
  let fenced;
  let changes;
  let clock;
  const members = [{ identifier: 'world_game', appId: 'fluxworld_game', unsyncedSubdirs: ['ml-cache'] }];
  const devices = [
    { name: SELF, deviceID: 'SELFDEV' }, { name: OLD, deviceID: 'OLDDEV' },
    { name: OTHER, deviceID: 'OTHERDEV' }, { name: LATE, deviceID: 'LATEDEV' },
  ];
  const gen = (n, by, list) => ({ n, by, members: list });

  // answers: holder -> what its /apps/foldergeneration and /apps/heldcomponents say
  // A holder the election freed by its silence does not answer unless a test says so.
  function build({ answers: given = {}, held = {} } = {}) {
    const answers = { [OLD]: { verdict: 'unreachable' }, ...given };
    calls = [];
    changes = [];
    stored = null;
    readyIn = null;
    fenced = null;
    const cache = new Map();
    s = {
      cache,
      folderWrites: {
        deleteFolder: sinon.stub().callsFake(async (id) => { calls.push(['delete', id]); return { status: 'success' }; }),
        folderConfig: sinon.stub().resolves({ devices: devices.map(({ deviceID }) => ({ deviceID })) }),
        patchFolder: sinon.stub().callsFake(async (id, fields) => {
          calls.push(['share', id, fields.devices.map((d) => d.deviceID).sort()]);
          return { status: 'success' };
        }),
        // each change: the folders, the members stored then, and the writes made before it
        generationChanged: sinon.stub().callsFake((ids) => {
          changes.push({ ids, members: stored && [...stored.members], at: calls.length });
        }),
      },
      runtime: {
        generationOf: sinon.stub().callsFake(async () => stored),
        setGeneration: sinon.stub().callsFake(async (name, g) => {
          stored = g ? JSON.parse(JSON.stringify(g)) : null;
          calls.push(g ? ['set', g.n, g.by, [...g.members]] : ['set', null]);
        }),
        recordReady: sinon.stub().callsFake(async (name, g) => { readyIn = g; calls.push(['recordReady', g]); }),
        readyGenerationOf: sinon.stub().callsFake(async () => readyIn),
        fencedOf: sinon.stub().callsFake(async () => fenced),
      },
      syncthing: {
        getConfigDevices: sinon.stub().resolves(devices),
        getDeviceId: sinon.stub().resolves('SELFDEV'),
        getDbStatus: sinon.stub().resolves({ needTotalItems: 0, sequence: 7 }),
        getDbCompletion: sinon.stub().resolves({ sequence: 100 }),
      },
      registry: { appLocation: sinon.stub().resolves([{ ip: SELF }, { ip: OLD }, { ip: OTHER }]) },
      identity: {
        AnswerPurpose: { HELD_COMPONENTS: 'held', FOLDER_GENERATION: 'generation' },
        IdentityVerdict: { VERIFIED },
        askSigned: sinon.stub().callsFake(async (holder, path, purpose, fields) => {
          const body = typeof fields === 'function' ? await fields('c'.repeat(32)) : fields;
          calls.push(['ask', holder, path, body?.generation ? { n: body.generation.n, members: body.generation.members } : undefined, body?.givenUp ?? null]);
          if (path === '/apps/heldcomponents') return held[holder] ?? { verdict: 'unreachable' };
          const answer = answers[holder];
          if (typeof answer === 'function') return answer(body);
          return answer ?? { verdict: VERIFIED, answer: { joined: true, generation: { n: body.generation.n, by: body.generation.by }, sequences: { fluxworld_game: 5 } } };
        }),
        answerSealer: sinon.stub().returns(async (answer) => answer),
      },
      reconciler: { dockerActual: sinon.stub().resolves({ running: false }) },
      role: {
        isPrimary: sinon.stub().returns(false),
        inTransition: sinon.stub().returns(null),
        standDown: sinon.stub().callsFake((identifier) => { calls.push(['standDown', identifier]); return true; }),
        Role: { PROMOTING: 'promoting' },
      },
      run: sinon.stub().callsFake(async (cmd, { params }) => {
        if (cmd === 'find') return { error: null, stdout: 'appdata\nml-cache\n.stfolder\n.stignore\n' };
        calls.push([cmd, ...params]);
        return { error: null, stdout: '' };
      }),
      bus: {
        publish: sinon.stub(), count: sinon.stub(), checkpoint: sinon.stub().resolves(), Checkpoint: { GENERATION_BEFORE_ASKS: 'beforeAsks', GENERATION_BEFORE_TAKE: 'beforeTake', GENERATION_BEFORE_ADMIT: 'beforeAdmit' },
      },
    };
    mod = proxyquire('../../ZelBack/src/services/appLifecycle/folderGeneration', {
      '../../lib/log': { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      '../utils/fluxEventBus': s.bus,
      '../utils/globalState': { receiveOnlySyncthingAppsCache: cache },
      '../messageHelper': { createDataMessage: (data) => ({ status: 'success', data }), createErrorMessage: (message) => ({ status: 'error', data: { message } }) },
      '../serviceHelper': { ensureObject: (o) => o, runCommand: s.run },
      '../peerIdentityService': s.identity,
      '../syncthingService': s.syncthing,
      '../appManagement/appsRuntimeState': s.runtime,
      '../appDatabase/registryManager': s.registry,
      '../appMonitoring/appReconciler': s.reconciler,
      '../appMonitoring/syncthingFolderWrites': s.folderWrites,
      '../utils/appConstants': { appsFolder },
      '../appSystem/volumeReservedNames': volumeReservedNames,
      '../appMonitoring/peerFolderLiveness': { signedPeerRequest: async (holder, challenge, fields) => fields(2) },
      '../utils/privileges': { nodeCallerOf: () => ({ collateral: 'col' }) },
      '../fluxNetworkHelper': { getLocalSocketAddress: async () => SELF },
      './primaryRole': s.role,
    });
    mod.noteMembers('game', members);
  }

  const published = (name) => s.bus.publish.getCalls().filter((c) => c.args[0] === name).map((c) => c.args[1]);
  const asked = (path) => calls.filter((c) => c[0] === 'ask' && c[2] === path);
  const res = () => ({ json: (body) => body });

  afterEach(() => {
    clock?.restore();
    clock = null;
    sinon.restore();
  });

  describe('compare', () => {
    beforeEach(() => build());

    it('orders by number, then by the address that opened it, with none before any', () => {
      expect(mod.compare(null, { n: 1, by: SELF })).to.be.below(0);
      expect(mod.compare({ n: 2, by: SELF }, { n: 1, by: OTHER })).to.be.above(0);
      expect(mod.compare({ n: 2, by: OLD }, { n: 2, by: SELF })).to.be.above(0);
      expect(mod.compare({ n: 2, by: SELF }, { n: 2, by: SELF })).to.equal(0);
      expect(mod.compare(null, null)).to.equal(0);
    });
  });

  describe('resetFolders', () => {
    it('drops every g: folder and empties its synced data, has it taken back receiving, and announces the generation it held', async () => {
      build();
      stored = gen(3, OTHER, [OTHER]);
      s.cache.set('fluxworld_game', { restarted: true });

      expect(await mod.resetFolders('game', members)).to.equal(true);
      expect(calls).to.deep.equal([
        ['delete', 'fluxworld_game'],
        ['rm', '-rf', `${appsFolder}fluxworld_game/appdata`],
      ]);
      expect(s.cache.get('fluxworld_game')).to.deep.equal({ restarted: false, numberOfExecutions: 0 });
      expect(published('copy:reset')).to.deep.equal([{ appName: 'game', folders: ['fluxworld_game'], generation: { n: 3, by: OTHER } }]);
    });

    it('counts a folder syncthing no longer holds as dropped', async () => {
      build();
      s.folderWrites.deleteFolder.resolves({ status: 'error', data: { httpStatus: 404 } });

      expect(await mod.resetFolders('game', members)).to.equal(true);
    });

    // A receiving folder's revert keeps a file this node itself wrote once it holds
    // the holders' index: the copy's synced data goes with its records.
    it('empties the synced data, leaving what the spec keeps off the network and syncthing\'s own files', async () => {
      build();

      await mod.resetFolders('game', members);

      expect(calls.filter((c) => c[0] === 'rm')).to.deep.equal([['rm', '-rf', `${appsFolder}fluxworld_game/appdata`]]);
    });

    it('announces nothing when the synced data could not be emptied', async () => {
      build();
      s.run.withArgs('rm').resolves({ error: new Error('busy') });

      expect(await mod.resetFolders('game', members)).to.equal(false);
      expect(published('copy:reset')).to.deep.equal([]);
    });

    it('empties nothing when the folder could not be dropped', async () => {
      build();
      s.folderWrites.deleteFolder.resolves({ status: 'error', data: { httpStatus: 500 } });

      await mod.resetFolders('game', members);

      expect(calls.filter((c) => c[0] === 'rm')).to.deep.equal([]);
    });

    it('announces nothing when a folder could not be dropped', async () => {
      build();
      s.folderWrites.deleteFolder.resolves({ status: 'error', data: { httpStatus: 500 } });

      expect(await mod.resetFolders('game', members)).to.equal(false);
      expect(published('copy:reset')).to.deep.equal([]);
    });
  });

  describe('openGeneration', () => {
    const opening = (n, members, extra = {}) => ({
      n, by: SELF, members, opening: { previous: null, freed: [OLD], sequences: {}, ...extra },
    });

    it('records a generation admitting itself alone, opened from the one it held, and shares with no holder before it asks any', async () => {
      build();
      stored = gen(2, OLD, [OLD, SELF, OTHER]);

      await mod.openGeneration('game', members, [OLD], SELF);

      const firstAsk = calls.findIndex((c) => c[0] === 'ask');
      expect(calls.slice(0, firstAsk)).to.deep.equal([
        ['set', 3, SELF, [SELF]],
        ['share', 'fluxworld_game', ['SELFDEV']],
      ]);
      expect(s.runtime.setGeneration.firstCall.args[1].opening).to.deep.equal({
        previous: { n: 2, by: OLD }, previousMembers: [OLD, SELF, OTHER], freed: [OLD], sequences: {},
      });
      expect(published('generation:opened')).to.deep.equal([{ appName: 'game', generation: { n: 3, by: SELF }, freed: [OLD] }]);
    });

    it('records the election decision the take-over carries out', async () => {
      build();
      s.syncthing.getDbCompletion.resolves({ sequence: 1 });

      await mod.openGeneration('game', members, [OLD], SELF, { decision: 'primaryResumed' });

      expect(stored.opening.decision).to.equal('primaryResumed');
    });

    it('asks every holder but itself to join, the ones it freed included, naming the generation it opened from', async () => {
      build();
      stored = gen(2, OLD, [OLD, SELF, OTHER, LATE]);
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OLD }, { ip: OTHER }, { ip: LATE }]);

      await mod.openGeneration('game', members, [OLD], SELF);

      expect(asked('/apps/foldergeneration').map((c) => [c[1], c[3]])).to.deep.equal([
        [OLD, { n: 3, members: [SELF, OLD] }],
        [OTHER, { n: 3, members: [SELF, OTHER] }],
        [LATE, { n: 3, members: [SELF, LATE] }],
      ]);
      const body = await s.identity.askSigned.getCalls().find((c) => c.args[1] === '/apps/foldergeneration').args[3]('c'.repeat(32));
      expect(body.previous).to.deep.equal({ n: 2, by: OLD });
    });

    it('admits the holders that joined and shares with them, leaving out the ones that did not answer', async () => {
      build({ answers: { [LATE]: { verdict: 'unreachable' } } });
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OLD }, { ip: OTHER }, { ip: LATE }]);

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(true);
      expect(stored).to.deep.equal(gen(1, SELF, [SELF, OTHER]));
      expect(calls.filter((c) => c[0] === 'share').pop()).to.deep.equal(['share', 'fluxworld_game', ['OTHERDEV', 'SELFDEV']]);
    });

    it('starts once it holds what every joined holder held, and is then no longer opening', async () => {
      build();

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(true);
      expect(stored.opening, 'still opening').to.equal(undefined);
      expect(published('generation:started')).to.deep.equal([{ appName: 'game', generation: gen(1, SELF, [SELF, OTHER]) }]);
    });

    it('does not start while it does not hold the sequence a joined holder answered with, and goes on with the same generation next pass', async () => {
      build();
      s.syncthing.getDbCompletion.resolves({ sequence: 4 });

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(stored).to.deep.include({ n: 1, by: SELF, members: [SELF, OTHER] });
      expect(stored.opening.sequences).to.deep.equal({ [OTHER]: { fluxworld_game: 5 } });
      sinon.assert.calledWith(s.bus.count, 'masterSlave:decision', 'world_game', 'generationUnsynced');

      s.syncthing.getDbCompletion.resolves({ sequence: 5 });
      expect(await mod.openGeneration('game', members, [], SELF)).to.equal(true);
      expect(published('generation:opened'), 'a second generation opened').to.have.lengthOf(1);
      expect(stored).to.deep.equal(gen(1, SELF, [SELF, OTHER]));
    });

    it('does not start while it has not pulled what it holds of theirs', async () => {
      build();
      s.syncthing.getDbStatus.onFirstCall().resolves({ needTotalItems: 0, sequence: 7 }).resolves({ needTotalItems: 2 });

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
    });

    it('keeps what a joined holder last answered when it does not answer again', async () => {
      build({ answers: { [OTHER]: { verdict: 'unreachable' } } });
      stored = opening(1, [SELF, OTHER], { sequences: { [OTHER]: { fluxworld_game: 9 } } });
      s.syncthing.getDbCompletion.resolves({ sequence: 8 });

      expect(await mod.openGeneration('game', members, [], SELF)).to.equal(false);
      expect(stored.opening.sequences).to.deep.equal({ [OTHER]: { fluxworld_game: 9 } });
      expect(stored.members).to.deep.equal([SELF, OTHER]);
    });

    it('leaves out a joined holder gone from the app\'s locations, and starts without it', async () => {
      build();
      stored = opening(1, [SELF, OTHER], { sequences: { [OTHER]: { fluxworld_game: 99 } } });
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OLD }]);

      expect(await mod.openGeneration('game', members, [], SELF)).to.equal(true);
      expect(stored).to.deep.equal(gen(1, SELF, [SELF]));
    });

    it('asks a holder it freed again on each pass, and admits it once it joins', async () => {
      build();
      stored = opening(1, [SELF], {});
      s.identity.askSigned.callsFake(async (holder, path, purpose, fields) => {
        const body = await fields('c'.repeat(32));
        calls.push(['ask', holder, path]);
        return { verdict: VERIFIED, answer: { joined: true, generation: { n: body.generation.n, by: body.generation.by }, sequences: {} } };
      });

      expect(await mod.openGeneration('game', members, [], SELF)).to.equal(true);

      expect(asked('/apps/foldergeneration').map((c) => c[1])).to.deep.equal([OLD, OTHER]);
      expect(stored.members).to.deep.equal([SELF, OLD, OTHER]);
    });

    // A member of the generation it opened from holds that world's data.
    it('does not start while a member of the generation it opened from answers without joining, running nothing', async () => {
      const refusing = (refused) => ({ verdict: VERIFIED, answer: { joined: false, refused, generation: gen(2, OLD, [OLD, SELF, OTHER]) } });
      // eslint-disable-next-line no-restricted-syntax
      for (const refused of ['fenced', 'opening', 'not emptied']) {
        build({ answers: { [OTHER]: refusing(refused) } });
        stored = gen(2, OLD, [OLD, SELF, OTHER]);

        // eslint-disable-next-line no-await-in-loop
        expect(await mod.openGeneration('game', members, [OLD], SELF), refused).to.equal(false);
        sinon.assert.calledWith(s.bus.count, 'masterSlave:decision', 'world_game', 'generationAwaitsMember');
        expect(stored.opening, refused).to.not.equal(undefined);
      }
    });

    it('starts once the member it waited for joins', async () => {
      let refuse = true;
      build({
        answers: {
          [OTHER]: (body) => (refuse
            ? { verdict: VERIFIED, answer: { joined: false, refused: 'fenced', generation: gen(2, OLD, [OLD, SELF, OTHER]) } }
            : { verdict: VERIFIED, answer: { joined: true, generation: { n: body.generation.n, by: body.generation.by }, sequences: {} } }),
        },
      });
      stored = gen(2, OLD, [OLD, SELF, OTHER]);

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      refuse = false;
      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(true);
      expect(stored).to.deep.equal(gen(3, SELF, [SELF, OTHER]));
    });

    it('waits for no holder outside the generation it opened from, nor for one that does not answer', async () => {
      build({
        answers: {
          [OTHER]: { verdict: VERIFIED, answer: { joined: false, refused: 'not ready', generation: gen(2, OLD, [OLD, SELF]) } },
          [LATE]: { verdict: 'unreachable' },
        },
      });
      stored = gen(2, OLD, [OLD, SELF, LATE]);
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OLD }, { ip: OTHER }, { ip: LATE }]);

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(true);
    });

    it('does not start, and goes on with it, when a holder answers from a newer generation another node is still opening', async () => {
      build({
        answers: {
          [OTHER]: {
            verdict: VERIFIED,
            answer: {
              joined: false, refused: 'opening', generation: { ...gen(3, OTHER, [OTHER]), opening: { previous: { n: 2, by: OLD } } },
            },
          },
        },
      });
      stored = gen(2, OLD, [OLD, SELF, OTHER]);

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(stored).to.deep.include({ n: 3, by: SELF });
      expect(stored.opening).to.not.equal(undefined);
    });

    it('gives its take-over up for a newer started generation a member of it holds, taking it outside it', async () => {
      build({ answers: { [OTHER]: { verdict: VERIFIED, answer: { joined: false, refused: 'another generation', generation: gen(4, LATE, [LATE, OTHER]) } } } });
      stored = gen(2, OLD, [OLD, SELF, OTHER]);

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);

      expect(stored).to.deep.equal(gen(4, LATE, [LATE, OTHER]));
      expect(calls.filter((c) => c[0] === 'share').pop()).to.deep.equal(['share', 'fluxworld_game', ['SELFDEV']]);
      expect(published('generation:gaveWay')).to.deep.equal([{ appName: 'game', generation: { n: 3, by: SELF }, to: { n: 4, by: LATE } }]);
      expect(calls.filter((c) => c[0] === 'delete'), 'its copy is kept').to.deep.equal([]);
    });

    // The world the take-over replaces is alive.
    it('gives its take-over up, not started, for the generation it opened from when a member of it runs the app', async () => {
      build({ answers: { [OTHER]: { verdict: VERIFIED, answer: { joined: false, refused: 'running', generation: gen(2, OLD, [OLD, SELF, OTHER]) } } } });
      stored = gen(2, OLD, [OLD, SELF, OTHER]);

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);

      expect(stored).to.deep.equal(gen(2, OLD, [OLD, SELF, OTHER]));
      expect(calls.filter((c) => c[0] === 'share').pop()).to.deep.equal(['share', 'fluxworld_game', ['OLDDEV', 'OTHERDEV', 'SELFDEV']]);
      expect(published('generation:gaveWay')).to.deep.equal([{ appName: 'game', generation: { n: 3, by: SELF }, to: { n: 2, by: OLD } }]);
      expect(published('generation:started')).to.deep.equal([]);
    });

    it('sends every holder that joined its take-over back when it gives it up', async () => {
      build({ answers: { [OTHER]: { verdict: VERIFIED, answer: { joined: false, refused: 'running', generation: gen(2, OLD, [OLD, SELF, OTHER, LATE]) } } } });
      stored = opening(3, [SELF, LATE], {
        previous: { n: 2, by: OLD }, previousMembers: [OLD, SELF, OTHER, LATE], sequences: { [LATE]: {} },
      });
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OLD }, { ip: OTHER }, { ip: LATE }]);

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);

      expect(stored).to.deep.equal(gen(2, OLD, [OLD, SELF, OTHER, LATE]));
      const back = calls.filter((c) => c[0] === 'ask' && c[4] !== null);
      expect(back.map((c) => [c[1], c[3], c[4]])).to.deep.equal([[LATE, { n: 2, members: [OLD, SELF, OTHER, LATE] }, { n: 3, by: SELF }]]);
    });

    it('goes back to no generation when it opened its take-over from none', async () => {
      build({ answers: { [OTHER]: { verdict: VERIFIED, answer: { joined: false, refused: 'running', generation: null } } } });

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);

      expect(stored).to.equal(null);
      expect(published('generation:gaveWay')).to.deep.equal([{ appName: 'game', generation: { n: 1, by: SELF }, to: null }]);
    });

    it('keeps its take-over for a holder that runs the app outside the generation it opened from, asking no member of it when opened from outside', async () => {
      build({ answers: { [OTHER]: { verdict: VERIFIED, answer: { joined: false, refused: 'running', generation: gen(2, OLD, [OLD, SELF]) } } } });
      stored = gen(2, OLD, [OLD, SELF]);
      await mod.openGeneration('game', members, [OLD], SELF);
      expect(published('generation:gaveWay')).to.deep.equal([]);

      build({ answers: { [OTHER]: { verdict: VERIFIED, answer: { joined: false, refused: 'running', generation: gen(2, OLD, [OLD]) } } } });
      stored = opening(3, [SELF], {
        previous: { n: 2, by: OLD }, previousMembers: [OLD], outside: true,
      });
      await mod.openGeneration('game', members, [], SELF);
      expect(published('generation:gaveWay')).to.deep.equal([]);
    });

    it('keeps its take-over when the newer generation is answered by a holder outside it, or a holder joined its own', async () => {
      const outsider = { verdict: VERIFIED, answer: { joined: false, refused: 'not ready', generation: gen(4, LATE, [LATE]) } };
      build({ answers: { [OTHER]: outsider } });
      stored = gen(2, OLD, [OLD, SELF, OTHER]);
      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(stored).to.deep.include({ n: 3, by: SELF });

      const member = { verdict: VERIFIED, answer: { joined: false, refused: 'another generation', generation: gen(4, LATE, [LATE, OTHER]) } };
      build({ answers: { [OTHER]: member } });
      stored = opening(3, [SELF, LATE], { previous: { n: 2, by: OLD }, previousMembers: [OLD, SELF, OTHER], sequences: { [LATE]: {} } });
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OTHER }, { ip: LATE }]);
      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(stored).to.deep.include({ n: 3, by: SELF });
    });

    it('starts without a holder that answers from an older generation', async () => {
      build({ answers: { [OTHER]: { verdict: VERIFIED, answer: { joined: false, refused: 'another generation', generation: null } } } });
      stored = gen(2, OLD, [OLD, SELF, OTHER]);

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(true);
      expect(stored.members).to.deep.equal([SELF]);
    });

    it('does not take the app over while its own generation leaves it out and it is not ready for it', async () => {
      build();
      stored = gen(2, OLD, [OLD]);
      readyIn = { n: 1, by: OTHER };

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(s.runtime.setGeneration.called).to.equal(false);
      expect(asked('/apps/foldergeneration')).to.deep.equal([]);
    });

    it('takes the app over from outside its generation on the copy it kept once ready for it, while no member answers holding it, asking no member', async () => {
      build();
      stored = gen(2, OLD, [OLD]);
      readyIn = { n: 2, by: OLD };

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(true);
      expect(stored).to.deep.include({ n: 3, by: SELF });
      expect(asked('/apps/foldergeneration').map((c) => c[1])).to.deep.equal([OTHER]);
      expect(calls.filter((c) => c[0] === 'delete')).to.deep.equal([]);
    });

    it('does not start a take-over opened from outside while a member of the generation it was opened from answers holding it', async () => {
      build();
      stored = opening(3, [SELF], {
        previous: { n: 2, by: OLD }, previousMembers: [OLD], outside: true, freed: [OLD],
      });
      s.identity.askSigned.callsFake(async (holder, path) => {
        calls.push(['ask', holder, path]);
        if (path === '/apps/heldcomponents') return { verdict: VERIFIED, answer: { generation: { game: { n: 2, by: OLD } }, ready: {} } };
        return { verdict: 'unreachable' };
      });

      expect(await mod.openGeneration('game', members, [], SELF)).to.equal(false);
      expect(asked('/apps/foldergeneration').map((c) => c[1])).to.deep.equal([OTHER]);
    });

    it('does not take the app over from outside its generation while a member answers holding it', async () => {
      build({ held: { [LATE]: { verdict: VERIFIED, answer: { generation: { game: { n: 2, by: OLD } }, ready: {} } } } });
      stored = gen(2, OLD, [OLD, LATE]);
      readyIn = { n: 2, by: OLD };

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(s.runtime.setGeneration.called).to.equal(false);
    });

    it('does not take the app over before it has pulled everything announced to it', async () => {
      build();
      s.syncthing.getDbStatus.resolves({ needTotalItems: 3, sequence: 7 });

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(s.runtime.setGeneration.called).to.equal(false);
    });

    it('does not take the app over when its generation cannot be recorded, or its folders limited to it', async () => {
      build();
      s.runtime.setGeneration.rejects(new Error('db down'));
      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);

      build();
      s.folderWrites.patchFolder.resolves({ status: 'error' });
      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(asked('/apps/foldergeneration')).to.deep.equal([]);
    });

    it('does not start when a newer generation replaced its own while it asked', async () => {
      build({
        answers: {
          [OTHER]: (body) => {
            stored = gen(5, LATE, [LATE, SELF]);
            return { verdict: VERIFIED, answer: { joined: true, generation: { n: body.generation.n, by: body.generation.by } } };
          },
        },
      });

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(false);
      expect(stored).to.deep.equal(gen(5, LATE, [LATE, SELF]));
    });

    it('waits for nothing from a joined holder whose folders hold nothing', async () => {
      build({
        answers: { [OTHER]: (body) => ({ verdict: VERIFIED, answer: { joined: true, generation: { n: body.generation.n, by: body.generation.by }, sequences: {} } }) },
      });
      s.syncthing.getDbCompletion.resolves({ sequence: 0 });

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(true);
    });
  });

  describe('openingHere', () => {
    it('is a generation this node opened and has not started on', async () => {
      build();
      expect(await mod.openingHere('game', SELF)).to.equal(false);
      stored = { ...gen(2, SELF, [SELF]), opening: { previous: null, freed: [], sequences: {} } };
      expect(await mod.openingHere('game', SELF)).to.equal(true);
      stored = gen(2, SELF, [SELF]);
      expect(await mod.openingHere('game', SELF)).to.equal(false);
      stored = { ...gen(2, OTHER, [OTHER, SELF]), opening: { previous: null, freed: [], sequences: {} } };
      expect(await mod.openingHere('game', SELF)).to.equal(false);
    });
  });

  describe('startsWithin', () => {
    const heldAnswer = (generation) => ({ verdict: VERIFIED, answer: { generation: generation ? { game: generation } : {}, ready: {} } });

    it('starts within no generation when no holder holds one', async () => {
      build({ held: { [OLD]: heldAnswer(null), [OTHER]: heldAnswer(null) } });
      expect(await mod.startsWithin('game', SELF)).to.equal(true);
    });

    it('starts within its generation when every other holder holds it and they admit each other', async () => {
      build({ held: { [OLD]: heldAnswer({ n: 2, by: OTHER }), [OTHER]: heldAnswer({ n: 2, by: OTHER }) } });
      stored = gen(2, OTHER, [OTHER, SELF, OLD]);
      expect(await mod.startsWithin('game', SELF)).to.equal(true);
    });

    it('does not, when a holder holds another generation', async () => {
      build({ held: { [OLD]: heldAnswer({ n: 3, by: OLD }), [OTHER]: heldAnswer({ n: 2, by: OTHER }) } });
      stored = gen(2, OTHER, [OTHER, SELF, OLD]);
      expect(await mod.startsWithin('game', SELF)).to.equal(false);
    });

    it('does not, when a holder holds none while it holds one', async () => {
      build({ held: { [OLD]: heldAnswer(null), [OTHER]: heldAnswer({ n: 2, by: OTHER }) } });
      stored = gen(2, OTHER, [OTHER, SELF, OLD]);
      expect(await mod.startsWithin('game', SELF)).to.equal(false);
    });

    it('does not, when its generation leaves a holder out', async () => {
      build({ held: { [OLD]: heldAnswer({ n: 2, by: OTHER }), [OTHER]: heldAnswer({ n: 2, by: OTHER }) } });
      stored = gen(2, OTHER, [OTHER, SELF]);
      expect(await mod.startsWithin('game', SELF)).to.equal(false);
    });

    it('does not, when its generation leaves it out, asking no one', async () => {
      build();
      stored = gen(2, OTHER, [OTHER]);
      expect(await mod.startsWithin('game', SELF)).to.equal(false);
      expect(asked('/apps/heldcomponents')).to.deep.equal([]);
    });

    it('does not, when a holder does not answer', async () => {
      build({ held: { [OTHER]: heldAnswer(null) } });
      expect(await mod.startsWithin('game', SELF)).to.equal(false);
    });

    it('rejects when its generation cannot be read', async () => {
      build();
      s.runtime.generationOf.rejects(new Error('db down'));
      let error;
      await mod.startsWithin('game', SELF).catch((e) => { error = e; });
      expect(error?.message).to.equal('db down');
    });
  });

  describe('POST /apps/foldergeneration', () => {
    const offer = (g, previous = null) => ({ body: {
      folder: 'fluxworld_game', generation: g, previous, challenge: 'c',
    } });

    it('joins a newer generation that names it while it runs nothing, sharing only within it, and answers its sequences', async () => {
      build();
      stored = null;

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res());

      expect(answer.data).to.deep.equal({
        folder: 'fluxworld_game', generation: { n: 2, by: OTHER }, joined: true, sequences: { fluxworld_game: 7 },
      });
      expect(stored).to.deep.equal(gen(2, OTHER, [OTHER, SELF]));
      expect(calls.filter((c) => c[0] === 'share')).to.deep.equal([['share', 'fluxworld_game', ['OTHERDEV', 'SELFDEV']]]);
      expect(published('generation:joined')).to.deep.equal([{ appName: 'game', generation: { n: 2, by: OTHER }, member: true }]);
      sinon.assert.calledWith(s.identity.answerSealer, 'generation');
    });

    it('refuses to join a newer generation while it runs a g: component of the app', async () => {
      build();
      s.reconciler.dockerActual.resolves({ running: true });

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res());

      expect(answer.data).to.deep.include({ joined: false, refused: 'running' });
      expect(stored).to.equal(null);
    });

    it('refuses to join while it is the primary, or becoming it, and when docker cannot say', async () => {
      build();
      s.role.isPrimary.returns(true);
      expect((await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res())).data.refused).to.equal('running');
      s.role.isPrimary.returns(false);
      s.role.inTransition.returns('promoting');
      expect((await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res())).data.refused).to.equal('running');
      s.role.inTransition.returns(null);
      s.reconciler.dockerActual.rejects(new Error('docker down'));
      expect((await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res())).data.refused).to.equal('running');
      expect(stored).to.equal(null);
    });

    it('refuses an older generation and keeps its own', async () => {
      build();
      stored = gen(4, LATE, [LATE, SELF]);

      const answer = await mod.folderGeneration(offer(gen(3, OTHER, [OTHER, SELF])), res());

      expect(answer.data).to.deep.include({ joined: false, refused: 'older', generation: gen(4, LATE, [LATE, SELF]) });
      expect(stored).to.deep.equal(gen(4, LATE, [LATE, SELF]));
    });

    it('takes a newer generation that leaves it out, running or not, keeping its copy and sharing it with no holder', async () => {
      build();
      s.reconciler.dockerActual.resolves({ running: true });

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER])), res());

      expect(answer.data).to.deep.include({ joined: false, generation: { n: 2, by: OTHER } });
      expect(stored).to.deep.equal(gen(2, OTHER, [OTHER]));
      expect(calls.filter((c) => c[0] === 'share')).to.deep.equal([['share', 'fluxworld_game', ['SELFDEV']]]);
      expect(calls.filter((c) => c[0] === 'delete')).to.deep.equal([]);
      expect(published('generation:joined')).to.deep.equal([{ appName: 'game', generation: { n: 2, by: OTHER }, member: false }]);
    });

    it('enters its generation by a list that names it once ready for it, emptying its copy before it shares', async () => {
      build();
      stored = gen(2, OTHER, [OTHER]);
      readyIn = { n: 2, by: OTHER };

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res());

      expect(answer.data).to.deep.include({ joined: true });
      expect(stored.members).to.deep.equal([OTHER, SELF]);
      expect(calls.map((c) => c[0])).to.deep.equal(['delete', 'rm', 'set', 'share']);
      expect(published('copy:reset')).to.deep.equal([{ appName: 'game', folders: ['fluxworld_game'], generation: { n: 2, by: OTHER } }]);
    });

    it('does not enter its generation while not ready for it, and keeps its copy', async () => {
      build();
      stored = gen(2, OTHER, [OTHER]);
      readyIn = { n: 1, by: OLD };

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res());

      expect(answer.data).to.deep.include({ joined: false, refused: 'not ready' });
      expect(stored.members).to.deep.equal([OTHER]);
      expect(calls.filter((c) => c[0] === 'delete')).to.deep.equal([]);
    });

    it('does not enter, and stays outside, when its copy could not be emptied', async () => {
      build();
      stored = gen(2, OTHER, [OTHER]);
      readyIn = { n: 2, by: OTHER };
      s.folderWrites.deleteFolder.resolves({ status: 'error', data: { httpStatus: 500 } });

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res());

      expect(answer.data).to.deep.include({ joined: false, refused: 'not emptied' });
      expect(stored.members).to.deep.equal([OTHER]);
    });

    // A fenced copy holds what its cut-off world wrote; once released it resets.
    it('refuses to join a take-over while fenced', async () => {
      build();
      stored = gen(2, OLD, [OLD, SELF]);
      fenced = { since: new Date(0) };

      const answer = await mod.folderGeneration(offer(gen(3, OTHER, [OTHER, SELF]), { n: 2, by: OLD }), res());

      expect(answer.data).to.deep.include({ joined: false, refused: 'fenced' });
      expect(stored).to.deep.equal(gen(2, OLD, [OLD, SELF]));
    });

    it('takes its generation\'s new list while a member', async () => {
      build();
      stored = gen(2, OTHER, [OTHER, SELF]);

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF, LATE])), res());

      expect(answer.data).to.deep.include({ joined: true });
      expect(stored.members).to.deep.equal([OTHER, SELF, LATE]);
    });

    it('is put outside its generation by a list that leaves it out', async () => {
      build();
      stored = gen(2, OTHER, [OTHER, SELF]);

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER])), res());

      expect(answer.data).to.deep.include({ joined: false });
      expect(stored.members).to.deep.equal([OTHER]);
    });

    it('writes nothing for its own generation\'s list while it is outside it and the list leaves it out', async () => {
      build();
      stored = gen(2, OTHER, [OTHER]);

      const answer = await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, LATE])), res());

      expect(answer.data).to.deep.include({ joined: false });
      expect(s.runtime.setGeneration.called).to.equal(false);
    });

    it('does not join a generation opened from another than the one it holds', async () => {
      build();
      stored = gen(1, OLD, [OLD, SELF]);

      expect((await mod.folderGeneration(offer(gen(3, OTHER, [OTHER, SELF]), { n: 2, by: OTHER }), res())).data)
        .to.deep.include({ joined: false, refused: 'another generation', generation: gen(1, OLD, [OLD, SELF]) });
      expect((await mod.folderGeneration(offer(gen(3, OTHER, [OTHER, SELF])), res())).data)
        .to.deep.include({ joined: false, refused: 'another generation' });
      expect(stored).to.deep.equal(gen(1, OLD, [OLD, SELF]));
    });

    it('does not join from a generation that leaves it out until ready for it, and empties its copy as it joins', async () => {
      build();
      stored = gen(2, OLD, [OLD, OTHER]);

      expect((await mod.folderGeneration(offer(gen(3, OTHER, [OTHER, SELF]), { n: 2, by: OLD }), res())).data)
        .to.deep.include({ joined: false, refused: 'not ready' });
      expect(stored).to.deep.equal(gen(2, OLD, [OLD, OTHER]));

      readyIn = { n: 2, by: OLD };
      expect((await mod.folderGeneration(offer(gen(3, OTHER, [OTHER, SELF]), { n: 2, by: OLD }), res())).data)
        .to.deep.include({ joined: true });
      expect(stored).to.deep.equal(gen(3, OTHER, [OTHER, SELF]));
      expect(calls.filter((c) => c[0] === 'delete')).to.have.lengthOf(1);
    });

    describe('a take-over this node opened and has not started on', () => {
      const P = { n: 2, by: OLD };
      const mine = (extra = {}) => ({
        ...gen(3, SELF, [SELF]), opening: { previous: P, previousMembers: [OLD, SELF, OTHER], freed: [OLD], sequences: {}, ...extra },
      });

      it('gives way to one opened from the same generation that orders after it, joining it with the copy it holds', async () => {
        build();
        stored = mine();

        const answer = await mod.folderGeneration(offer(gen(3, OTHER, [OTHER, SELF]), P), res());

        expect(answer.data).to.deep.include({ joined: true, sequences: { fluxworld_game: 7 } });
        expect(stored).to.deep.equal(gen(3, OTHER, [OTHER, SELF]));
        expect(calls.filter((c) => c[0] === 'delete')).to.deep.equal([]);
        expect(published('generation:gaveWay')).to.deep.equal([{ appName: 'game', generation: { n: 3, by: SELF }, to: { n: 3, by: OTHER } }]);
      });

      it('gives way to one opened from it', async () => {
        build();
        stored = mine();

        const answer = await mod.folderGeneration(offer(gen(4, OTHER, [OTHER, SELF]), { n: 3, by: SELF }), res());

        expect(answer.data).to.deep.include({ joined: true });
        expect(stored).to.deep.equal(gen(4, OTHER, [OTHER, SELF]));
      });

      it('keeps its own against one that orders before it, one opened from another generation, and once a holder joined it', async () => {
        build();
        stored = mine();
        expect((await mod.folderGeneration(offer(gen(3, '10.0.0.0:16127', ['10.0.0.0:16127', SELF]), P), res())).data.refused).to.equal('older');
        expect((await mod.folderGeneration(offer(gen(4, OTHER, [OTHER, SELF]), { n: 3, by: LATE }), res())).data.refused).to.equal('opening');

        stored = { ...mine(), members: [SELF, LATE] };
        expect((await mod.folderGeneration(offer(gen(3, OTHER, [OTHER, SELF]), P), res())).data)
          .to.deep.include({ joined: false, refused: 'opening', generation: { ...gen(3, SELF, [SELF, LATE]), opening: { previous: P } } });
        expect(stored.opening).to.not.equal(undefined);
      });

      it('never gives way when it opened it from outside the generation it held', async () => {
        build();
        stored = mine({ outside: true });

        expect((await mod.folderGeneration(offer(gen(4, OTHER, [OTHER, SELF]), { n: 3, by: SELF }), res())).data.refused).to.equal('opening');
        expect(stored.opening).to.not.equal(undefined);
      });
    });

    describe('a take-over it joined, given up', () => {
      const back = (g, givenUp) => ({ body: {
        folder: 'fluxworld_game', generation: g, givenUp, challenge: 'c',
      } });

      it('goes back to the generation the take-over was opened from', async () => {
        build();
        stored = gen(3, OTHER, [OTHER, SELF]);

        const answer = await mod.folderGeneration(back(gen(2, OLD, [OLD, SELF, OTHER]), { n: 3, by: OTHER }), res());

        expect(answer.data).to.deep.include({ joined: true, generation: { n: 2, by: OLD } });
        expect(stored).to.deep.equal(gen(2, OLD, [OLD, SELF, OTHER]));
        expect(calls.filter((c) => c[0] === 'share').pop()).to.deep.equal(['share', 'fluxworld_game', ['OLDDEV', 'OTHERDEV', 'SELFDEV']]);
        expect(published('generation:gaveWay')).to.deep.equal([{ appName: 'game', generation: { n: 3, by: OTHER }, to: { n: 2, by: OLD } }]);
      });

      it('goes back to no generation', async () => {
        build();
        stored = gen(1, OTHER, [OTHER, SELF]);

        expect((await mod.folderGeneration(back(null, { n: 1, by: OTHER }), res())).data).to.deep.include({ joined: true, generation: null });
        expect(stored).to.equal(null);
      });

      it('stays where it is while it holds another generation, or runs the app', async () => {
        build();
        stored = gen(4, LATE, [LATE, SELF]);
        expect((await mod.folderGeneration(back(gen(2, OLD, [OLD, SELF]), { n: 3, by: OTHER }), res())).data.refused).to.equal('another generation');
        expect(stored).to.deep.equal(gen(4, LATE, [LATE, SELF]));

        stored = gen(3, OTHER, [OTHER, SELF]);
        s.reconciler.dockerActual.resolves({ running: true });
        expect((await mod.folderGeneration(back(gen(2, OLD, [OLD, SELF]), { n: 3, by: OTHER }), res())).data.refused).to.equal('running');
        expect(stored).to.deep.equal(gen(3, OTHER, [OTHER, SELF]));
      });

      it('answers an error for a malformed given-up generation', async () => {
        build();
        expect((await mod.folderGeneration(back(null, { n: 'x' }), res())).status).to.equal('error');
      });
    });

    it('answers an error for a malformed previous generation', async () => {
      build();
      const bad = { body: { folder: 'fluxworld_game', generation: gen(2, OTHER, [OTHER, SELF]), previous: { n: 'x' } } };
      expect((await mod.folderGeneration(bad, res())).status).to.equal('error');
    });

    it('answers an error for a folder of no g: app it holds, and for a malformed generation', async () => {
      build();
      expect((await mod.folderGeneration({ body: { folder: 'nope', generation: gen(1, OTHER, [OTHER]) } }, res())).status).to.equal('error');
      expect((await mod.folderGeneration({ body: { folder: 'fluxworld_game', generation: { n: 0, by: OTHER, members: [OTHER] } } }, res())).status).to.equal('error');
      expect((await mod.folderGeneration({ body: { folder: 'fluxworld_game', generation: { n: 1, by: OTHER, members: [] } } }, res())).status).to.equal('error');
      expect((await mod.folderGeneration({ body: { folder: 'fluxworld_game', generation: { n: 1, by: OTHER, members: Array(65).fill(OTHER) } } }, res())).status).to.equal('error');
      expect((await mod.folderGeneration({ body: { folder: 'fluxworld_game' } }, res())).status).to.equal('error');
      expect(s.runtime.setGeneration.called).to.equal(false);
    });

    it('answers an error, joining nothing, when its generation cannot be recorded', async () => {
      build();
      s.runtime.setGeneration.rejects(new Error('db down'));

      expect((await mod.folderGeneration(offer(gen(2, OTHER, [OTHER, SELF])), res())).status).to.equal('error');
      expect(published('generation:joined')).to.deep.equal([]);
    });
  });

  describe('generationPass', () => {
    const heldAnswer = (generation, ready) => ({ verdict: VERIFIED, answer: { generation: { game: generation }, ready: { game: ready } } });

    it('does nothing for an app it holds no generation of', async () => {
      build();
      await mod.generationPass('game', members, SELF);
      expect(calls).to.deep.equal([]);
    });

    it('stops what it runs when its generation leaves it out, and is not yet ready', async () => {
      build();
      stored = gen(2, OTHER, [OTHER]);
      s.role.isPrimary.returns(true);

      await mod.generationPass('game', members, SELF);

      expect(calls).to.deep.equal([['standDown', 'world_game']]);
      expect(published('generation:outside')).to.deep.equal([{ appName: 'game', generation: { n: 2, by: OTHER }, stopped: ['world_game'] }]);
    });

    it('is ready, outside its generation and running nothing, once for that generation, keeping its copy', async () => {
      build();
      stored = gen(2, OTHER, [OTHER]);

      await mod.generationPass('game', members, SELF);
      await mod.generationPass('game', members, SELF);

      expect(calls).to.deep.equal([['recordReady', { n: 2, by: OTHER }]]);
      expect(published('copy:ready')).to.deep.equal([{ appName: 'game', generation: { n: 2, by: OTHER } }]);
      expect(s.role.standDown.called).to.equal(false);
    });

    it('is ready again for a newer generation that leaves it out', async () => {
      build();
      stored = gen(3, LATE, [LATE]);
      readyIn = { n: 2, by: OTHER };

      await mod.generationPass('game', members, SELF);

      expect(readyIn).to.deep.equal({ n: 3, by: LATE });
      expect(calls.filter((c) => c[0] === 'delete')).to.deep.equal([]);
    });

    it('is not ready while docker cannot say whether it runs a component', async () => {
      build();
      stored = gen(2, OTHER, [OTHER]);
      s.reconciler.dockerActual.rejects(new Error('docker down'));
      s.role.standDown.returns(false);

      await mod.generationPass('game', members, SELF);

      expect(readyIn).to.equal(null);
    });

    it('hands its generation to no holder, as a member that is not the primary', async () => {
      build({ held: { [OLD]: heldAnswer(null, null) } });
      stored = gen(2, SELF, [SELF, OTHER]);

      await mod.generationPass('game', members, SELF);

      expect(asked('/apps/foldergeneration')).to.deep.equal([]);
      expect(asked('/apps/heldcomponents')).to.deep.equal([]);
      expect(stored.members).to.deep.equal([SELF, OTHER]);
    });

    it('admits, as the writer its owner stopped, a holder ready for its generation', async () => {
      build({ held: { [OLD]: heldAnswer({ n: 2, by: SELF }, { n: 2, by: SELF }) } });
      stored = gen(2, SELF, [SELF, OTHER]);
      s.folderWrites.folderConfig.resolves({ type: 'sendreceive', devices: devices.map(({ deviceID }) => ({ deviceID })) });

      await mod.generationPass('game', members, SELF);

      expect(stored.members).to.deep.equal([SELF, OTHER, OLD]);
    });

    it('admits no one as a member whose folder receives and that is not the primary', async () => {
      build({ held: { [OLD]: heldAnswer({ n: 2, by: SELF }, { n: 2, by: SELF }) } });
      stored = gen(2, SELF, [SELF, OTHER]);
      s.folderWrites.folderConfig.resolves({ type: 'receiveonly', devices: devices.map(({ deviceID }) => ({ deviceID })) });

      await mod.generationPass('game', members, SELF);

      expect(stored.members).to.deep.equal([SELF, OTHER]);
      expect(asked('/apps/heldcomponents')).to.deep.equal([]);
    });

    it('hands its generation, as the primary, to a holder on an older one', async () => {
      build({ held: { [OLD]: heldAnswer(null, null) } });
      stored = gen(2, SELF, [SELF, OTHER]);
      s.role.isPrimary.returns(true);

      await mod.generationPass('game', members, SELF);

      expect(asked('/apps/foldergeneration').map((c) => [c[1], c[3]])).to.deep.include([OLD, { n: 2, members: [SELF, OTHER] }]);
    });

    it('admits, as the primary, a holder ready for its generation, and hands every member the new list', async () => {
      build({ held: { [OLD]: heldAnswer({ n: 2, by: SELF }, { n: 2, by: SELF }) } });
      stored = gen(2, SELF, [SELF, OTHER]);
      s.role.isPrimary.returns(true);

      await mod.generationPass('game', members, SELF);

      expect(stored.members).to.deep.equal([SELF, OTHER, OLD]);
      expect(calls.filter((c) => c[0] === 'share').pop()).to.deep.equal(['share', 'fluxworld_game', ['OLDDEV', 'OTHERDEV', 'SELFDEV']]);
      expect(published('generation:admitted')).to.deep.equal([{ appName: 'game', peer: OLD, generation: { n: 2, by: SELF } }]);
      expect(asked('/apps/foldergeneration').map((c) => [c[1], c[3].members])).to.deep.equal([
        [OTHER, [SELF, OTHER, OLD]], [OLD, [SELF, OTHER, OLD]],
      ]);
    });

    it('does not admit a holder ready for another generation, and tells it its own', async () => {
      build({ held: { [OLD]: heldAnswer({ n: 2, by: SELF }, { n: 1, by: OLD }) } });
      stored = gen(2, SELF, [SELF, OTHER]);
      s.role.isPrimary.returns(true);

      await mod.generationPass('game', members, SELF);

      expect(stored.members).to.deep.equal([SELF, OTHER]);
      expect(asked('/apps/foldergeneration').map((c) => c[1])).to.include(OLD);
    });

    it('leaves alone a holder on a newer generation, and one that does not answer', async () => {
      build({ held: { [OLD]: heldAnswer({ n: 5, by: LATE }, { n: 5, by: LATE }) } });
      stored = gen(2, SELF, [SELF]);
      s.role.isPrimary.returns(true);
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OLD }, { ip: OTHER }]);

      await mod.generationPass('game', members, SELF);

      expect(asked('/apps/foldergeneration')).to.deep.equal([]);
      expect(stored.members).to.deep.equal([SELF]);
    });

    it('hands the list, as the primary, only to members that do not yet hold it', async () => {
      build();
      stored = gen(2, SELF, [SELF, OTHER]);
      s.role.isPrimary.returns(true);
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OTHER }]);

      await mod.generationPass('game', members, SELF);
      await mod.generationPass('game', members, SELF);

      expect(asked('/apps/foldergeneration').map((c) => c[1])).to.deep.equal([OTHER]);
    });

    it('hands the list again to a member that did not take it', async () => {
      build({ answers: { [OTHER]: { verdict: 'unreachable' } } });
      stored = gen(2, SELF, [SELF, OTHER]);
      s.role.isPrimary.returns(true);
      s.registry.appLocation.resolves([{ ip: SELF }, { ip: OTHER }]);

      await mod.generationPass('game', members, SELF);
      await mod.generationPass('game', members, SELF);

      expect(asked('/apps/foldergeneration').map((c) => c[1])).to.deep.equal([OTHER, OTHER]);
    });
  });

  describe('standsDownFor', () => {
    const answers = (generation) => ({ verdict: VERIFIED, answer: { generation: generation ? { game: generation } : {}, ready: {} } });

    it('stands down for any named node while it holds no generation, asking nobody', async () => {
      build();
      expect(await mod.standsDownFor('game', OLD)).to.equal(true);
      expect(asked('/apps/heldcomponents')).to.deep.equal([]);
    });

    it('stands down for a named node its generation admits, asking nobody', async () => {
      build();
      stored = gen(2, SELF, [SELF, OTHER]);
      expect(await mod.standsDownFor('game', OTHER)).to.equal(true);
      expect(asked('/apps/heldcomponents')).to.deep.equal([]);
    });

    it('keeps running for a named node outside its generation that answers from it or an older one', async () => {
      build({ held: { [OLD]: answers({ n: 2, by: SELF }), [LATE]: answers({ n: 1, by: OLD }) } });
      stored = gen(2, SELF, [SELF, OTHER]);
      expect(await mod.standsDownFor('game', OLD)).to.equal(false);
      expect(await mod.standsDownFor('game', LATE)).to.equal(false);
    });

    it('keeps running for a named node outside its generation that does not answer', async () => {
      build();
      stored = gen(2, SELF, [SELF, OTHER]);
      expect(await mod.standsDownFor('game', OLD)).to.equal(false);
    });

    it('stands down for a named node that answers holding a newer generation', async () => {
      build({ held: { [OLD]: answers({ n: 3, by: OLD }) } });
      stored = gen(2, SELF, [SELF, OTHER]);
      expect(await mod.standsDownFor('game', OLD)).to.equal(true);
    });
  });

  describe('a change of who is in a generation', () => {
    const shareAt = (i) => calls.findIndex((c, j) => j >= i && c[0] === 'share');

    it('stops device lists read before it once stored, before its own device write, on opening and on the holders that joined', async () => {
      build();

      expect(await mod.openGeneration('game', members, [OLD], SELF)).to.equal(true);

      expect(changes.map(({ ids, members: list }) => [ids, list])).to.deep.equal([
        [['fluxworld_game'], [SELF]],
        [['fluxworld_game'], [SELF, OTHER]],
      ]);
      changes.forEach(({ at }) => expect(shareAt(at), 'the share write comes after the change').to.be.at.least(at));
    });

    it('stops them when a holder is admitted', async () => {
      const heldAnswer = (generation, ready) => ({ verdict: VERIFIED, answer: { generation: { game: generation }, ready: { game: ready } } });
      build({ held: { [OLD]: heldAnswer({ n: 2, by: SELF }, { n: 2, by: SELF }) } });
      stored = gen(2, SELF, [SELF, OTHER]);
      s.role.isPrimary.returns(true);

      await mod.generationPass('game', members, SELF);

      expect(changes.map(({ ids, members: list }) => [ids, list])).to.deep.equal([[['fluxworld_game'], [SELF, OTHER, OLD]]]);
    });

    it('stops them when a holder takes a generation it is handed', async () => {
      build();

      await mod.folderGeneration({ body: {
        folder: 'fluxworld_game', generation: gen(2, OTHER, [OTHER, SELF]), previous: null, challenge: 'c',
      } }, res());

      expect(changes.map(({ ids, members: list }) => [ids, list])).to.deep.equal([[['fluxworld_game'], [OTHER, SELF]]]);
    });

    it('is not made by a generation offer it refuses', async () => {
      build();
      stored = gen(3, LATE, [LATE, SELF]);

      await mod.folderGeneration({ body: {
        folder: 'fluxworld_game', generation: gen(2, OTHER, [OTHER, SELF]), previous: null, challenge: 'c',
      } }, res());

      expect(changes).to.deep.equal([]);
    });
  });
});
