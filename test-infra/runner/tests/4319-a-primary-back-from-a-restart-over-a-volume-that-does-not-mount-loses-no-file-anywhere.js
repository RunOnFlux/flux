// weight: heavy
/*
 * FluxOS starts on the primary of an app with two g: components, and the volume of one does not
 * mount. The other one's container ran on meanwhile.
 *
 *   syncthing knows the volume's folder     the standby takes the whole app over, with every file
 *   syncthing has no such folder            the same: the standby says itself that its copy is whole
 *   no such folder, and the standby is      nothing moves, and the healthy component runs on. The
 *   cut off                                 app goes once the two are joined again
 *   no such folder, and the standby has     nothing moves: the standby's syncthing needs nothing, and
 *   lost its files of it                    the standby does not take that for a whole copy
 *
 * The other holder's copies are watched throughout: what is missing here is deleted nowhere.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import {
  blockTraffic, crashFluxos, releaseFluxos, unblockTraffic,
} from '../framework/container.js';
import {
  dropConnections, getFolderConfig, getFolderStatus, removeFolderConfig, scanFolder,
} from '../framework/syncthing-real.js';
import { resetFdm } from '../framework/fdm-control.js';
import { waitFor } from '../framework/wait.js';
import {
  bootHandoverFleet, createHandoverFleet, placeHandoverApp, FIRST, SECOND,
} from '../framework/handover-fleet.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const COMPONENTS = ['db', 'web'];
const LOCATION_TTL_S = 30 * 60;
const SYNCTHING_PORT = 16129;

describe('a primary back from a restart over a volume that does not mount', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const apps = {};
  const client = (i) => env.clients[i];

  before(async function () {
    this.timeout(1500000);
    // Locations outlive every wait here, so none ends a role in place of what is tested.
    env = await createHandoverFleet({ hookCtx: this, fluxapps: { locationTtlS: LOCATION_TTL_S } });
    await bootHandoverFleet(env);
    await Promise.all(['known', 'unknown', 'cut', 'emptied'].map(async (key) => {
      apps[key] = await placeHandoverApp(env, `e2e${key}${stamp}`, COMPONENTS);
    }));
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('the standby takes the whole app over, and no file is lost', async function () {
    this.timeout(1200000);
    const app = apps.known;
    const copies = app.watchCopies(SECOND);
    await app.write(FIRST, 'db', 'last.txt', 'db-last');
    await crashFluxos(client(FIRST).container, { hold: true });
    await app.loseVolume(FIRST, 'web');
    await releaseFluxos(client(FIRST).container);

    await app.waitForRunsAll(SECOND, 600000);
    expect(await app.read(SECOND, 'db', 'last.txt')).to.equal('db-last');
    expect(copies.stop(), 'files missing from the other holder').to.deep.equal([]);
  });

  // The folder stays away: it is made again only once its volume mounts.
  const loseFolderToo = async (app) => {
    await crashFluxos(client(FIRST).container, { hold: true });
    await app.loseVolume(FIRST, 'web');
    await removeFolderConfig(client(FIRST), app.folderOf('web'));
    expect(await getFolderConfig(client(FIRST), app.folderOf('web')), 'fixture: the folder is away').to.equal(null);
  };

  it('the standby takes it over when syncthing here has no folder for the volume', async function () {
    this.timeout(1500000);
    const app = apps.unknown;
    const copies = app.watchCopies(SECOND);
    await loseFolderToo(app);
    await releaseFluxos(client(FIRST).container);

    await app.waitForRunsAll(SECOND, 600000);
    expect(await Promise.all(COMPONENTS.map((name) => app.read(SECOND, name, `${name}.txt`)))).to.deep.equal(COMPONENTS);
    expect(await app.installedOn(FIRST), 'the old primary keeps the app').to.equal(true);

    await app.giveVolumeBack(FIRST, 'web');
    await waitFor(async () => (await app.folderType(FIRST, 'web')) === 'receiveonly', {
      timeout: 180000, interval: 3000, label: 'the folder is made again, receiving',
    });
    await app.holdsFor(30000, { [FIRST]: [], [SECOND]: COMPONENTS });
    expect(await app.read(FIRST, 'web', 'web.txt'), 'the volume that was away').to.equal('web');
    expect(copies.stop(), 'files missing from the other holder').to.deep.equal([]);
  });

  it('nothing moves when the standby is cut off as well, and it goes once they are joined', async function () {
    this.timeout(1500000);
    const app = apps.cut;
    const mark = client(FIRST).getLastEventId();
    await blockTraffic(client(SECOND).container, [client(FIRST).ip], SYNCTHING_PORT);
    await blockTraffic(client(FIRST).container, [client(SECOND).ip], SYNCTHING_PORT);
    try {
      await dropConnections(client(FIRST), [client(SECOND)]);
      await loseFolderToo(app);
      await releaseFluxos(client(FIRST).container);
      await app.waitForStayed(FIRST, mark, async () => {
        expect(await app.runningOn(FIRST), 'the healthy component runs on').to.include('db');
      });
    } finally {
      await unblockTraffic(client(SECOND).container, [client(FIRST).ip], SYNCTHING_PORT);
      await unblockTraffic(client(FIRST).container, [client(SECOND).ip], SYNCTHING_PORT);
    }
    await app.waitForRunsAll(SECOND, 600000);
    expect(await Promise.all(COMPONENTS.map((name) => app.read(SECOND, name, `${name}.txt`)))).to.deep.equal(COMPONENTS);
  });

  it('nothing moves to a standby that has lost its files of it', async function () {
    this.timeout(1500000);
    const app = apps.emptied;
    const mark = client(FIRST).getLastEventId();
    // Only once the primary's copy is away: until then the standby could take the files again.
    await loseFolderToo(app);
    // The standby's own next pass finds the files gone and asks for them, and needs them from then
    // on. Parked before that pass, it answers from what syncthing says until then.
    const heldFrom = client(SECOND).getLastEventId();
    await client(SECOND).holdCheckpoint('syncthing:beforeFolderStep', app.folderOf('web'));
    await client(SECOND).waitForEvent('checkpoint:held', (d) => d.name === 'syncthing:beforeFolderStep', 120000, { afterId: heldFrom });
    await app.removeData(SECOND, 'web');
    await scanFolder(client(SECOND), app.folderOf('web'));
    const lost = async () => {
      const status = await getFolderStatus(client(SECOND), app.folderOf('web'));
      return [status.state, status.needTotalItems, status.globalBytes > 0, status.receiveOnlyChangedDeletes > 0];
    };
    try {
      await waitFor(async () => { expect(await lost()).to.deep.equal(['idle', 0, true, true]); return true; }, {
        timeout: 60000, interval: 1000, label: 'fixture: the standby has recorded its files as gone and needs nothing',
      });
      await releaseFluxos(client(FIRST).container);

      await app.waitForStayed(FIRST, mark, async () => {
        expect(await app.runningOn(FIRST), 'the healthy component runs on').to.include('db');
      });
      expect(await lost(), 'what the standby\'s syncthing said to the end').to.deep.equal(['idle', 0, true, true]);
    } finally {
      await client(SECOND).releaseAllCheckpoints();
    }
  });
});
