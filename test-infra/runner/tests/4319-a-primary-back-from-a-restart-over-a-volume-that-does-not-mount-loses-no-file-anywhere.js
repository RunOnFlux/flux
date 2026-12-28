// weight: heavy
/*
 * FluxOS starts on the primary of an app with two g: components, and the volume of one does not
 * mount. The other one's container ran on meanwhile.
 *
 *   syncthing knows the volume's folder     the standby takes the whole app over, with every file
 *   syncthing has no such folder            nothing shows that another holder has all of its data:
 *                                           nothing moves. Once the volume mounts the folder is
 *                                           made again, and one holder runs the whole app
 *
 * The other holder's copies are watched throughout: what is missing here is deleted nowhere.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { getFolderConfig, removeFolderConfig } from '../framework/syncthing-real.js';
import { resetFdm } from '../framework/fdm-control.js';
import { waitHolding } from '../framework/wait.js';
import {
  bootHandoverFleet, createHandoverFleet, placeHandoverApp, FIRST, SECOND,
} from '../framework/handover-fleet.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const COMPONENTS = ['db', 'web'];
const LOCATION_TTL_S = 30 * 60;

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
    await Promise.all(['known', 'unknown'].map(async (key) => {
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

  it('nothing moves while its syncthing has no folder for the volume', async function () {
    this.timeout(1500000);
    const app = apps.unknown;
    const copies = app.watchCopies(SECOND);
    await crashFluxos(client(FIRST).container, { hold: true });
    await app.loseVolume(FIRST, 'web');
    await removeFolderConfig(client(FIRST), app.folderOf('web'));
    const mark = client(FIRST).getLastEventId();
    await releaseFluxos(client(FIRST).container);

    const until = Date.now() + 60000;
    await waitHolding(async () => {
      const running = await app.oneHolderAtMost();
      expect(running[FIRST], 'the healthy component runs on').to.include('db');
      return Date.now() > until;
    }, { timeout: 90000, interval: 3000, label: 'the app stays where it is' });
    expect(app.handedOver(FIRST, mark), 'it was left to a holder nothing shows to have the data').to.deep.equal([]);
    expect(await getFolderConfig(client(FIRST), app.folderOf('web')), 'fixture: the folder is still away').to.not.be.ok;

    await app.giveVolumeBack(FIRST, 'web');
    const runner = await app.waitForOneRunsAll(600000);
    expect(await Promise.all(COMPONENTS.map((name) => app.read(runner, name, `${name}.txt`)))).to.deep.equal(COMPONENTS);
    expect(copies.stop(), 'files missing from the other holder').to.deep.equal([]);
  });
});
