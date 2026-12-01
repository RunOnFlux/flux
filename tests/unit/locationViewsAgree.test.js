const { expect } = require('chai');
const { specHash } = require('./fixtures/specHash');
const config = require('config');
const dbHelper = require('../../ZelBack/src/services/dbHelper');
const messageStore = require('../../ZelBack/src/services/appMessaging/messageStore');
const registryManager = require('../../ZelBack/src/services/appDatabase/registryManager');
const { requireMongo, releaseMongo } = require('./dbTestHelper');
const { SIGTERM_EXPIRY_MS } = require('../../ZelBack/src/services/utils/appConstants');

// Where an app runs is kept twice: the location table, and the view derived
// from the event log. Every event that changes one is applied to both, and the
// two must give the same answer for every order the events can arrive in.
describe('the location table and the event-derived view agree', () => {
  after(releaseMongo);

  before(requireMongo);

  const ips = [];
  let locations;
  let events;

  const envelope = { version: 1, timestamp: 1, pubKey: 'PUB', signature: 'SIG' };

  async function reportRunning(ip, appName, broadcastedAt) {
    const data = {
      type: 'fluxapprunning',
      version: 2,
      apps: [{ name: appName, hash: specHash(appName), runningSince: new Date(broadcastedAt).toISOString() }],
      ip,
      broadcastedAt,
      osUptime: 1000,
      staticIp: false,
    };
    await messageStore.storeBatchAppRunningMessages([{ ...envelope, data }]);
  }

  async function shutDown(ip, broadcastedAt) {
    const message = {
      type: 'fluxnodesigterm', version: 1, ip, broadcastedAt,
    };
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.SIGTERM, { message, envelope });
    await messageStore.expireLocationsForSigterm(ip, broadcastedAt);
  }

  async function remove(ip, appName, broadcastedAt) {
    const message = {
      type: 'fluxappremoved', version: 1, appName, ip, broadcastedAt,
    };
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPREMOVED, { message, envelope });
    await messageStore.removeLocationForAppRemoved(ip, appName, broadcastedAt);
  }

  // One message naming every app given (version 2), applied as a node takes one
  // from a peer.
  async function removeTogether(ip, appNames, broadcastedAt) {
    const message = {
      type: 'fluxappremoved', version: 2, apps: appNames, ip, broadcastedAt,
    };
    await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPREMOVED, { message, envelope });
    expect(await messageStore.storeAppRemovedMessage(message)).to.equal(true);
  }

  async function evict(ip, evictedAt) {
    await messageStore.applyEviction(ip, evictedAt);
  }

  beforeEach(async () => {
    const db = dbHelper.databaseConnection();
    const database = db.db(config.database.appsglobal.database);
    locations = database.collection(config.database.appsglobal.collections.appsLocations);
    events = database.collection(config.database.appsglobal.collections.appStateEvents);
  });

  afterEach(async () => {
    await locations.deleteMany({ ip: { $in: ips } });
    await events.deleteMany({ ip: { $in: ips } });
    ips.length = 0;
  });

  // Running report at `runningAt`; `event` applied after it, at `eventAt`.
  const cases = [
    { title: 'an older shutdown', event: shutDown, offset: -30000, running: true },
    { title: 'a newer shutdown, inside its grace', event: shutDown, offset: 30000, running: true },
    { title: 'an older removal', event: remove, offset: -30000, running: true },
    { title: 'a removal at the same instant', event: remove, offset: 0, running: false },
    { title: 'a newer removal', event: remove, offset: 30000, running: false },
    { title: 'an older eviction', event: evict, offset: -30000, running: true },
    { title: 'an eviction at the same instant', event: evict, offset: 0, running: true },
    { title: 'a newer eviction', event: evict, offset: 30000, running: false },
  ];

  cases.forEach(({
    title, event, offset, running,
  }, index) => {
    it(`${title} arriving after the report: ${running ? 'running' : 'not running'} in both`, async () => {
      const ip = `203.0.113.${100 + index}:16127`;
      const appName = `viewsagree${index}`;
      ips.push(ip);
      const runningAt = Date.now() - 60000;

      await reportRunning(ip, appName, runningAt);
      if (event === remove) await event(ip, appName, runningAt + offset);
      else await event(ip, runningAt + offset);

      const table = (await registryManager.appLocation(appName)).map((row) => row.ip);
      const derived = (await registryManager.appLocationFromEvents({ appname: appName })).map((row) => row.ip);

      expect(derived, 'the two views disagree').to.deep.equal(table);
      expect(table, 'both views agree on the wrong answer').to.deep.equal(running ? [ip] : []);
    });
  });

  // What a node reports of an app's instructions is the newest report's, in both
  // views: a field the newer report leaves out says nothing, and an older report
  // arriving late changes nothing.
  describe('what a node reports of an app\'s instructions', () => {
    const ip = '203.0.113.180:16127';
    const appName = 'viewsagreeinstructions';
    const FIELDS = ['instructionsApplied', 'instructionsOverridden', 'ownerStopped'];

    function reportWith(broadcastedAt, reported) {
      return {
        type: 'fluxapprunning',
        version: 2,
        apps: [{
          name: appName, hash: specHash(appName), runningSince: new Date(broadcastedAt - 1000).toISOString(), ...reported,
        }],
        ip,
        broadcastedAt,
        osUptime: 1000,
        staticIp: false,
      };
    }
    const byGossip = async (data) => {
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, { signedBroadcast: { ...envelope, data } });
      await messageStore.storeAppRunningMessage(data);
    };
    const bySync = (data) => messageStore.storeBatchAppRunningMessages([{ ...envelope, data }]);
    const reported = (row) => Object.fromEntries(FIELDS.filter((field) => row[field] !== undefined).map((field) => [field, row[field]]));

    async function bothViews() {
      const [table] = await registryManager.appLocation(appName);
      const [derived] = await registryManager.appLocationFromEvents({ appname: appName });
      expect(reported(derived), 'the two views disagree').to.deep.equal(reported(table));
      return reported(table);
    }

    [['by gossip', byGossip], ['by sync', bySync]].forEach(([how, store]) => {
      it(`keeps the newest report's fields, ${how}, and drops one the newer report leaves out`, async () => {
        ips.push(ip);
        const at = Date.now() - 60000;
        const all = { instructionsApplied: at - 5000, instructionsOverridden: at - 2000, ownerStopped: ['web'] };

        await store(reportWith(at, all));
        expect(await bothViews()).to.deep.equal(all);

        await store(reportWith(at - 30000, { instructionsApplied: at - 40000 }));
        expect(await bothViews(), 'an older report changed the fields').to.deep.equal(all);

        await store(reportWith(at + 30000, { instructionsApplied: at + 20000 }));
        expect(await bothViews()).to.deep.equal({ instructionsApplied: at + 20000 });
      });
    });
  });

  // A node leaving service names every app it removes in one message.
  describe('a removal naming several apps', () => {
    const ip = '203.0.113.170:16127';
    const apps = ['togethera', 'togetherb', 'togetherc'];

    async function reportRunningAll(at) {
      const data = {
        type: 'fluxapprunning',
        version: 2,
        apps: apps.map((name) => ({ name, hash: specHash(name), runningSince: new Date(at).toISOString() })),
        ip,
        broadcastedAt: at,
        osUptime: 1000,
        staticIp: false,
      };
      await messageStore.storeBatchAppRunningMessages([{ ...envelope, data }]);
    }

    async function bothViews(appName) {
      const table = (await registryManager.appLocation(appName)).map((row) => row.ip);
      const derived = (await registryManager.appLocationFromEvents({ appname: appName })).map((row) => row.ip);
      expect(derived, `the two views disagree on ${appName}`).to.deep.equal(table);
      return table;
    }

    it('removes each app it names from both views, and leaves the app it does not name', async () => {
      ips.push(ip);
      const runningAt = Date.now() - 60000;
      await reportRunningAll(runningAt);

      await removeTogether(ip, ['togethera', 'togetherb'], runningAt + 30000);

      expect(await bothViews('togethera')).to.deep.equal([]);
      expect(await bothViews('togetherb')).to.deep.equal([]);
      expect(await bothViews('togetherc')).to.deep.equal([ip]);
      expect((await events.findOne({ ip, type: 'appremoved' })).removedNames).to.deep.equal(['togethera', 'togetherb']);
    });

    it('is older than the report that follows it, which stands in both views', async () => {
      ips.push(ip);
      const runningAt = Date.now() - 60000;
      await reportRunningAll(runningAt);

      await removeTogether(ip, ['togethera'], runningAt - 30000);

      expect(await bothViews('togethera')).to.deep.equal([ip]);
    });

    it('ends the signed holding of each app it names', async () => {
      ips.push(ip);
      const nodeAt = async (address) => (address === ip ? { ip, pubkey: envelope.pubKey, txhash: 'TX', outidx: '0' } : null);
      const holdersOf = (appName) => registryManager.signedHoldersOf(appName, Date.now(), nodeAt);
      const runningAt = Date.now() - 60000;
      await reportRunningAll(runningAt);
      expect((await holdersOf('togethera')).map((holder) => holder.ip)).to.deep.equal([ip]);

      await removeTogether(ip, ['togethera'], runningAt + 30000);

      expect(await holdersOf('togethera')).to.deep.equal([]);
      expect((await holdersOf('togetherc')).map((holder) => holder.ip)).to.deep.equal([ip]);
    });
  });

  describe('an app name compared without case', () => {
    const ip = '203.0.113.160:16127';
    let now;
    beforeEach(() => { now = Date.now(); });

    it('is stored lowercased on the report naming the app and on its removal, and read in any case', async () => {
      ips.push(ip);
      await reportRunning(ip, 'CaseApp', now - 120000);
      await remove(ip, 'OtherApp', now - 60000);

      expect((await events.findOne({ ip, type: 'apprunning' })).appNames).to.deep.equal(['caseapp']);
      expect((await events.findOne({ ip, type: 'appremoved' })).removedNames).to.deep.equal(['otherapp']);
      expect((await registryManager.appLocationFromEvents({ appname: 'caseAPP' })).map((row) => [row.name, row.ip])).to.deep.equal([['CaseApp', ip]]);
    });

    it('is given to an event stored before events carried it', async () => {
      ips.push(ip);
      await events.insertMany([
        {
          ip, type: 'apprunning', dedupKey: 'v2', broadcastedAt: new Date(now - 120000), expireAt: new Date(now + 3600000),
          data: {
            type: 'fluxapprunning', version: 2, ip, broadcastedAt: now - 120000, osUptime: 1, staticIp: false, apps: [{ name: 'OldApp', hash: specHash('h'), runningSince: new Date(now - 120000).toISOString() }],
          },
        },
        {
          ip, type: 'appremoved', dedupKey: 'appremoved:Gone', broadcastedAt: new Date(now - 60000), expireAt: new Date(now + 3600000),
          data: { type: 'fluxappremoved', version: 1, ip, appName: 'Gone', broadcastedAt: now - 60000 },
        },
      ]);

      await messageStore.lowercaseStoredAppNames(events);

      expect((await events.findOne({ ip, type: 'apprunning' })).appNames).to.deep.equal(['oldapp']);
      expect((await events.findOne({ ip, type: 'appremoved' })).removedNames).to.deep.equal(['gone']);
      expect((await registryManager.appLocationFromEvents({ appname: 'oldapp' })).map((row) => row.ip)).to.deep.equal([ip]);
    });
  });

  describe('when a node moves', () => {
    const A = '203.0.113.150:16127';
    const B = '203.0.113.151:16127';
    const C = '203.0.113.152:16127';
    const A2 = '203.0.113.150:16157';
    const appName = 'viewsagreemoved';

    async function reportByGossip(ip, name, broadcastedAt) {
      const data = {
        type: 'fluxapprunning',
        version: 2,
        apps: [{ name, hash: specHash(name), runningSince: new Date(broadcastedAt).toISOString() }],
        ip,
        broadcastedAt,
        osUptime: 1000,
        staticIp: false,
      };
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, { signedBroadcast: { ...envelope, data } });
      await messageStore.storeAppRunningMessage(data);
    }

    async function move(oldIp, newIp, broadcastedAt) {
      const message = {
        type: 'fluxipchanged', version: 1, oldIP: oldIp, newIP: newIp, broadcastedAt,
      };
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED, { message, envelope });
      await messageStore.storeIPChangedMessage(message);
    }

    function orders(items) {
      if (items.length <= 1) return [items];
      return items.flatMap((item, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
    }

    // Each step is signed the given seconds before now, inside gossip's window.
    //
    // The event view is held to the answer in every order. The table only keeps
    // what has arrived, so it is held where it has what it needs: the report
    // arrives before what cancels it, and what was signed after a move arrives
    // after the move that says whose address it is.
    const scenarios = [
      {
        title: 'a report made before the move, arriving after it',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }],
        expected: [B],
      },
      {
        title: 'a report at the new address beside one made before the move',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }, { report: [B, 80] }],
        expected: [B],
      },
      {
        title: 'a removal at the new address',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }, { remove: [B, 80] }],
        expected: [],
      },
      {
        title: 'a removal made before the move',
        steps: [{ report: [A, 240] }, { remove: [A, 200] }, { move: [A, B, 160] }],
        expected: [],
      },
      {
        title: 'a removal at the old address by whoever holds it after the move',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }, { remove: [A, 80] }],
        expected: [B],
      },
      {
        title: 'a removal before the report and one after it, at the two addresses',
        steps: [{ remove: [A, 280] }, { report: [A, 240] }, { move: [A, B, 160] }, { remove: [B, 80] }],
        expected: [],
      },
      {
        title: 'a removal at the new address before the report, and one at the old address after it',
        steps: [{ remove: [B, 300] }, { report: [A, 240] }, { remove: [A, 200] }, { move: [A, B, 160] }],
        expected: [],
      },
      {
        title: 'an eviction of the new address before the report, and one of the old address after it',
        steps: [{ evict: [B, 300] }, { report: [A, 240] }, { evict: [A, 200] }, { move: [A, B, 160] }],
        expected: [],
      },
      {
        title: 'an eviction at the new address',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }, { evict: [B, 80] }],
        expected: [],
      },
      {
        title: 'an eviction made before the move',
        steps: [{ report: [A, 240] }, { evict: [A, 200] }, { move: [A, B, 160] }],
        expected: [],
      },
      {
        title: 'an eviction of the old address after the move',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }, { evict: [A, 80] }],
        expected: [B],
      },
      {
        title: 'a shutdown at the new address, inside its grace',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }, { shutDown: [B, 10] }],
        expected: [B],
      },
      {
        title: 'two moves',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }, { move: [B, C, 80] }],
        expected: [C],
      },
      {
        title: 'a move away and back',
        steps: [{ report: [A, 240] }, { move: [A, B, 160] }, { move: [B, A, 80] }],
        expected: [A],
      },
      {
        title: 'a move of the port alone',
        steps: [{ report: [A, 240] }, { move: [A, A2, 160] }],
        expected: [A2],
      },
      {
        title: 'a move announced at the same instant as the report',
        steps: [{ report: [A, 240] }, { move: [A, B, 240] }],
        expected: [A],
      },
    ];

    const cancels = (step) => step.remove || step.evict || step.shutDown;
    const signedAgo = (step) => Object.values(step)[0].at(-1);
    function tableHasWhatItNeeds(order) {
      const position = (step) => order.indexOf(step);
      return order.filter(cancels).every((cancel) => order.every((step) => {
        if (step.report) return position(step) < position(cancel);
        if (step.move && signedAgo(step) > signedAgo(cancel)) return position(step) < position(cancel);
        return true;
      }));
    }

    const writers = [
      { name: 'gossip', report: reportByGossip },
      { name: 'sync', report: reportRunning },
    ];

    writers.forEach((writer) => {
      scenarios.forEach(({ title, steps, expected }) => {
        describe(`${title}, reported by ${writer.name}: the same answer`, () => {
          orders(steps).forEach((order) => {
            const describeOrder = order.map((step) => Object.entries(step)[0].join(':')).join(' then ');
            it(`after ${describeOrder}`, async () => {
              const now = Date.now();
              const at = (seconds) => now - seconds * 1000;
              ips.push(A, B, C, A2);
              // eslint-disable-next-line no-restricted-syntax
              for (const step of order) {
                /* eslint-disable no-await-in-loop */
                if (step.report) await writer.report(step.report[0], appName, at(step.report[1]));
                if (step.move) await move(step.move[0], step.move[1], at(step.move[2]));
                if (step.remove) await remove(step.remove[0], appName, at(step.remove[1]));
                if (step.evict) await evict(step.evict[0], at(step.evict[1]));
                if (step.shutDown) await shutDown(step.shutDown[0], at(step.shutDown[1]));
                /* eslint-enable no-await-in-loop */
              }
              const derived = (await registryManager.appLocationFromEvents({ appname: appName })).map((row) => row.ip).sort();
              expect(derived, 'the event view').to.deep.equal(expected);
              if (tableHasWhatItNeeds(order)) {
                const table = (await registryManager.appLocation(appName)).map((row) => row.ip).sort();
                expect(table, 'the table').to.deep.equal(expected);
              }
            });
          });
        });
      });
    });

    it('a shutdown made before the move shortens the row at the new address', async () => {
      ips.push(A, B);
      const now = Date.now();
      await reportRunning(A, appName, now - 240000);
      await move(A, B, now - 160000);
      await shutDown(A, now - 200000);

      const [row] = await registryManager.appLocation(appName);
      const stored = await locations.findOne({ name: appName, ip: row.ip });
      expect(row.ip).to.equal(B);
      expect(stored.expireAt.getTime()).to.equal(now - 200000 + SIGTERM_EXPIRY_MS);
    });

    it('an ipchanged event that is not a move is not followed', async () => {
      ips.push(A, B);
      const now = Date.now();
      await reportRunning(A, appName, now - 240000);
      const notAMove = { type: 'fluxipchanged', version: 2, oldIP: A, newIP: B, broadcastedAt: now - 160000 };
      await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.IPCHANGED, { message: notAMove, envelope });

      expect((await registryManager.appLocationFromEvents({ appname: appName })).map((row) => row.ip)).to.deep.equal([A]);
    });

    it('a sync response prunes what a node stopped running where the node is now', async () => {
      ips.push(A, B);
      const now = Date.now();
      const report = (apps, broadcastedAt) => ({
        ...envelope,
        data: {
          type: 'fluxapprunning', version: 2, ip: A, broadcastedAt, osUptime: 1, staticIp: false,
          apps: apps.map((name) => ({ name, hash: specHash(name), runningSince: new Date(now - 300000).toISOString() })),
        },
      });
      await messageStore.storeBatchAppRunningMessages([report([appName, `${appName}gone`], now - 280000)]);
      await move(A, B, now - 160000);
      await messageStore.storeBatchAppRunningMessages([report([appName], now - 240000)]);
      await messageStore.pruneAppRunningLocations(new Map([[A, { names: [appName], broadcastedAt: now - 240000 }]]));

      expect((await registryManager.appLocation(`${appName}gone`)).map((row) => row.ip)).to.deep.equal([]);
      expect((await registryManager.appLocationFromEvents({ appname: `${appName}gone` })).map((row) => row.ip)).to.deep.equal([]);
      expect((await registryManager.appLocation(appName)).map((row) => row.ip)).to.deep.equal([B]);
    });

    describe('a report heard by gossip', () => {
      // taken as each test starts: a report older than gossip's window is refused
      let now;
      beforeEach(() => { now = Date.now(); });
      // as fluxCommunication takes one: the event, then the location rows
      async function gossip(ip, apps, broadcastedAt) {
        const data = {
          type: 'fluxapprunning', version: 2, ip, broadcastedAt, osUptime: 1, staticIp: false,
          apps: apps.map((name) => ({ name, hash: specHash(name), runningSince: new Date(now - 300000).toISOString() })),
        };
        await messageStore.storeAppStateEvent(messageStore.APP_STATE_EVENT_TYPES.APPRUNNING, { signedBroadcast: { ...envelope, data } });
        await messageStore.storeAppRunningMessage(data);
      }
      const inBothViews = async (name) => ({
        table: (await registryManager.appLocation(name)).map((row) => row.ip),
        events: (await registryManager.appLocationFromEvents({ appname: name })).map((row) => row.ip),
      });

      it('removes what its node stopped running', async () => {
        ips.push(A);
        await gossip(A, [appName, `${appName}gone`], now - 280000);
        await gossip(A, [appName], now - 240000);

        expect(await inBothViews(`${appName}gone`)).to.deep.equal({ table: [], events: [] });
        expect(await inBothViews(appName)).to.deep.equal({ table: [A], events: [A] });
      });

      it('removes nothing reported after it, when it arrives late', async () => {
        ips.push(A);
        await gossip(A, [appName, `${appName}new`], now - 120000);
        await gossip(A, [appName], now - 240000);

        expect(await inBothViews(`${appName}new`)).to.deep.equal({ table: [A], events: [A] });
      });

      it('at its node\'s new address, removes what the move carried and the node no longer runs', async () => {
        ips.push(A, B);
        await gossip(A, [appName, `${appName}static`], now - 280000);
        await move(A, B, now - 160000);
        await gossip(B, [appName], now - 60000);

        expect(await inBothViews(`${appName}static`)).to.deep.equal({ table: [], events: [] });
        expect(await inBothViews(appName)).to.deep.equal({ table: [B], events: [B] });
      });
    });

    it('a move leaves what was reported at the old address after it', async () => {
      ips.push(A, B);
      const now = Date.now();
      await reportRunning(A, appName, now - 80000);
      await move(A, B, now - 160000);

      expect((await registryManager.appLocation(appName)).map((row) => row.ip)).to.deep.equal([A]);
    });

    it('a report made before a move meets the node\'s row at its new address: the earlier runningSince stays', async () => {
      ips.push(A, B);
      const now = Date.now();
      await move(A, B, now - 160000);
      await reportRunning(B, appName, now - 80000);
      await reportByGossip(A, appName, now - 240000);

      const [row] = await registryManager.appLocation(appName);
      expect(new Date(row.runningSince).getTime()).to.equal(now - 240000);
    });

    it('a node that moved here is found by its address, by what it said before the move', async () => {
      ips.push(A, B);
      const now = Date.now();
      await reportRunning(A, appName, now - 240000);
      await move(A, B, now - 160000);

      expect((await registryManager.appLocationFromEvents({ ip: B })).map((row) => row.ip)).to.deep.equal([B]);
      expect(await registryManager.appLocationFromEvents({ ip: A })).to.deep.equal([]);
    });
  });
});
