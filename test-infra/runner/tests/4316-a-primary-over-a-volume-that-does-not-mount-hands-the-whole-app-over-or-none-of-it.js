// weight: heavy
/*
 * An app with two g: components, and the volume of one does not mount on the primary. The node
 * cannot tell why, so it keeps the app and tries again. The other component runs on there, and
 * every other holder stands aside for it.
 *
 *   the standby can run the app     both go to it, with every file
 *   the standby cannot either       nothing moves, and the healthy component runs on; the app
 *                                   goes once the standby can run it
 *   the standby is cut off          its copy cannot be shown to be whole: the same
 *   the volume mounts again         while the app is being handed over: one holder runs all of it
 *   the app has one component       it is down on the primary, and the standby takes it over
 *
 * The volume's folder is made to receive without a scan, which would read its files as deleted:
 * the other holder's copies are watched throughout.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { blockTraffic, unblockTraffic } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dropConnections } from '../framework/syncthing-real.js';
import { resetFdm } from '../framework/fdm-control.js';
import {
  bootHandoverFleet, createHandoverFleet, placeHandoverApp, FIRST, SECOND,
} from '../framework/handover-fleet.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const COMPONENTS = ['db', 'web'];
const SYNCTHING_PORT = 16129;

describe('a primary over a volume that does not mount', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const apps = {};
  const client = (i) => env.clients[i];
  const onlyDbOnFirst = (app) => async () => {
    expect(await app.runningOn(FIRST), 'the healthy component runs on').to.include('db');
  };

  before(async function () {
    this.timeout(1500000);
    env = await createHandoverFleet({ hookCtx: this });
    await bootHandoverFleet(env);
    await Promise.all(['goes', 'none', 'cut', 'back', 'alone'].map(async (key) => {
      apps[key] = await placeHandoverApp(env, `e2e${key}${stamp}`, key === 'alone' ? ['db'] : COMPONENTS);
    }));
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('hands both over to a holder that can run both, and no file is lost', async function () {
    this.timeout(1200000);
    const app = apps.goes;
    const mark = client(FIRST).getLastEventId();
    const copies = app.watchCopies(SECOND);
    await app.write(FIRST, 'db', 'last.txt', 'db-last');
    await app.loseVolume(FIRST, 'web');

    await app.waitForRunsAll(SECOND);
    const [handedOver] = app.handedOver(FIRST, mark);
    expect(handedOver?.cannotRun.map((c) => c.identifier)).to.deep.equal([`web_${app.appName}`]);
    await waitFor(async () => (await app.read(SECOND, 'db', 'last.txt')) === 'db-last', {
      timeout: 60000, interval: 2000, label: 'the last write is on the new primary',
    });
    expect(await app.installedOn(FIRST), 'the old primary keeps the app').to.equal(true);

    await app.giveVolumeBack(FIRST, 'web');
    await app.holdsFor(40000, { [FIRST]: [], [SECOND]: COMPONENTS });
    expect(await Promise.all(COMPONENTS.map((name) => app.folderType(FIRST, name)))).to.deep.equal(['receiveonly', 'receiveonly']);
    expect(copies.stop(), 'files missing from the other holder').to.deep.equal([]);
    expect(await app.read(FIRST, 'web', 'web.txt'), 'the volume that was away').to.equal('web');
  });

  it('hands over nothing while the standby cannot run the app either', async function () {
    this.timeout(1200000);
    const app = apps.none;
    const mark = client(FIRST).getLastEventId();
    await app.loseVolume(SECOND, 'db');
    // Its folder is paused while the volume is away, and nothing of it is a source to the primary.
    await app.pausedOverVolumeAway(SECOND, 'db');
    await app.loseVolume(FIRST, 'web');

    await app.waitForStayed(FIRST, mark, onlyDbOnFirst(app));

    await app.giveVolumeBack(SECOND, 'db');
    await app.waitForRunsAll(SECOND, 420000);
    expect(await Promise.all(COMPONENTS.map((name) => app.read(SECOND, name, `${name}.txt`)))).to.deep.equal(COMPONENTS);
  });

  it('hands over nothing while the standby is cut off', async function () {
    this.timeout(1200000);
    const app = apps.cut;
    const mark = client(FIRST).getLastEventId();
    await blockTraffic(client(SECOND).container, [client(FIRST).ip], SYNCTHING_PORT);
    await blockTraffic(client(FIRST).container, [client(SECOND).ip], SYNCTHING_PORT);
    try {
      await dropConnections(client(FIRST), [client(SECOND)]);
      await app.write(FIRST, 'db', 'cut.txt', 'cut');
      await app.loseVolume(FIRST, 'web');
      await app.waitForStayed(FIRST, mark, onlyDbOnFirst(app));
    } finally {
      await unblockTraffic(client(SECOND).container, [client(FIRST).ip], SYNCTHING_PORT);
      await unblockTraffic(client(FIRST).container, [client(SECOND).ip], SYNCTHING_PORT);
    }
    await app.waitForRunsAll(SECOND, 420000);
    await waitFor(async () => (await app.read(SECOND, 'db', 'cut.txt')) === 'cut', {
      timeout: 60000, interval: 2000, label: 'what was written while the standby was cut off is on the new primary',
    });
  });

  it('one holder runs all of it when the volume mounts again while it is handed over', async function () {
    this.timeout(1200000);
    const app = apps.back;
    const mark = client(FIRST).getLastEventId();
    await app.loseVolume(FIRST, 'web');
    await app.waitForHandedOver(FIRST, mark);
    await app.giveVolumeBack(FIRST, 'web');

    const runner = await app.waitForOneRunsAll();
    expect(await Promise.all(COMPONENTS.map((name) => app.read(runner, name, `${name}.txt`)))).to.deep.equal(COMPONENTS);
  });

  it('hands over an app whose one component is over it', async function () {
    this.timeout(1200000);
    const app = apps.alone;
    const copies = app.watchCopies(SECOND);
    await app.loseVolume(FIRST, 'db');

    await app.waitForRunsAll(SECOND);
    expect(await app.read(SECOND, 'db', 'db.txt')).to.equal('db');
    expect(copies.stop(), 'files missing from the other holder').to.deep.equal([]);
  });
});
