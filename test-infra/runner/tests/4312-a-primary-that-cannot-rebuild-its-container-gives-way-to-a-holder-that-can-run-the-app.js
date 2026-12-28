// weight: heavy
/*
 * The container of a g: app's primary is gone, and its image cannot be pulled there. The
 * primary stands down once a connected holder has the app's data in full and can start it,
 * and that holder runs the app with every file. The old primary keeps the app, and is a
 * standby once its container is rebuilt.
 *
 *   the standby can run it          it takes over, the primary's last write included
 *   the standby is cut off          its data cannot be shown to be whole: the primary stays,
 *                                   and stands down once the two are joined again
 *   the standby's owner stopped it  it could not start: the same
 *   no holder can pull              both containers are gone: nothing moves, and once the
 *                                   registry answers the first holder rebuilt runs the app
 *   the app has written nothing     there is no data to hold: the standby takes over
 *   all it holds is an empty file   that file is the owner's data: it takes over once it has it
 *   the registry answers at once    the rebuild works while the app is being handed over: one
 *                                   holder runs it, and both have their container
 *
 * Each test has an app of its own on the same holders. Real syncthing: what lets the primary
 * go is what its peer holds.
 */
import { describe, it, before, beforeEach } from 'mocha';
import { expect } from 'chai';
import { blockTraffic, unblockTraffic } from '../framework/container.js';
import { closeRegistryApart, openRegistryApart } from '../framework/registry-helper.js';
import { clearRegistryFaults, setRegistryFault } from '../framework/external-http-control.js';
import { waitFor } from '../framework/wait.js';
import { dropConnections } from '../framework/syncthing-real.js';
import { resetFdm } from '../framework/fdm-control.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import {
  bootHandoverFleet, createHandoverFleet, placeHandoverApp, FIRST, SECOND, HOLDERS,
} from '../framework/handover-fleet.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SYNCTHING_PORT = 16129;

describe('a g: primary that cannot rebuild its container', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const apps = {};
  const client = (i) => env.clients[i];

  before(async function () {
    this.timeout(1500000);
    env = await createHandoverFleet({ hookCtx: this });
    await bootHandoverFleet(env);
    await Promise.all(['takes', 'cut', 'stopped', 'nobody', 'empty', 'blank', 'blip'].map(async (key) => {
      apps[key] = await placeHandoverApp(env, `e2e${key}${stamp}`, ['game'], { writes: !['empty', 'blank'].includes(key) });
    }));
  });

  beforeEach(async function () {
    this.timeout(60000);
    await clearRegistryFaults();
    await Promise.all(HOLDERS.map((i) => openRegistryApart(client(i).container)));
  });

  afterTeardown(async function () {
    await clearRegistryFaults().catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('a standby with the data and a container takes over with every file, and the old primary is a standby once rebuilt', async function () {
    this.timeout(1200000);
    const app = apps.takes;
    const mark = client(FIRST).getLastEventId();
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    await app.write(FIRST, 'game', 'last.txt', 'last');
    await app.loseContainer(FIRST, 'game');

    await app.waitForRunsAll(SECOND);
    const [handedOver] = app.handedOver(FIRST, mark);
    expect(handedOver?.cannotRun, 'what could not run').to.deep.equal([{ identifier: app.identifier, reason: 'container_not_rebuilt' }]);
    expect(handedOver.holder.split(':')[0], 'the holder it was left to').to.equal(client(SECOND).ip);
    expect(await app.read(SECOND, 'game', 'game.txt'), 'what the app wrote').to.equal('game');
    await waitFor(async () => (await app.read(SECOND, 'game', 'last.txt')) === 'last', {
      timeout: 60000, interval: 2000, label: 'the last write is on the new primary',
    });
    expect(await app.installedOn(FIRST), 'the old primary keeps the app').to.equal(true);
    expect(await app.folderType(FIRST, 'game')).to.equal('receiveonly');
    expect(await app.folderType(SECOND, 'game')).to.equal('sendreceive');

    const beforeOpen = client(FIRST).getLastEventId();
    await openRegistryApart(client(FIRST).container);
    await app.waitForRebuilt(FIRST, 'game', beforeOpen);
    await app.holdsFor(30000, { [FIRST]: [], [SECOND]: ['game'] });
    expect(app.handedOver(FIRST, mark), 'it stood down once').to.have.lengthOf(1);
  });

  it('it stays the primary while the standby is cut off, and stands down once it is joined again', async function () {
    this.timeout(1200000);
    const app = apps.cut;
    const mark = client(FIRST).getLastEventId();
    await blockTraffic(client(SECOND).container, [client(FIRST).ip], SYNCTHING_PORT);
    await blockTraffic(client(FIRST).container, [client(SECOND).ip], SYNCTHING_PORT);
    try {
      await dropConnections(client(FIRST), [client(SECOND)]);
      await closeRegistryApart(client(FIRST).container, 'REJECT');
      await app.write(FIRST, 'game', 'cut.txt', 'cut');
      await app.loseContainer(FIRST, 'game');

      await app.waitForStayed(FIRST, mark);
      expect(await app.oneHolderAtMost()).to.deep.equal({ [FIRST]: [], [SECOND]: [] });
    } finally {
      await unblockTraffic(client(SECOND).container, [client(FIRST).ip], SYNCTHING_PORT);
      await unblockTraffic(client(FIRST).container, [client(SECOND).ip], SYNCTHING_PORT);
    }

    await app.waitForRunsAll(SECOND, 420000);
    expect(app.handedOver(FIRST, mark)).to.have.lengthOf(1);
    await waitFor(async () => (await app.read(SECOND, 'game', 'cut.txt')) === 'cut', {
      timeout: 60000, interval: 2000, label: 'what was written while the standby was cut off is on the new primary',
    });
  });

  it('it stays the primary while the standby\'s owner has it stopped there, and stands down once it is started', async function () {
    this.timeout(1200000);
    const app = apps.stopped;
    const owner = async (action) => {
      const { zelidauth } = await authenticate(client(SECOND).url, appOwnerKey());
      const answer = await client(SECOND).appControl(action, app.appName, zelidauth);
      expect(answer.data?.status, `${action}: ${JSON.stringify(answer.data)}`).to.equal('success');
    };
    await owner('appstop');
    const mark = client(FIRST).getLastEventId();
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    await app.loseContainer(FIRST, 'game');

    await app.waitForStayed(FIRST, mark);

    await owner('appstart');
    await app.waitForRunsAll(SECOND, 420000);
    expect(app.handedOver(FIRST, mark)).to.have.lengthOf(1);
  });

  it('it stays the primary while no holder has a container, and one holder runs the app once the registry answers', async function () {
    this.timeout(1200000);
    const app = apps.nobody;
    const mark = client(FIRST).getLastEventId();
    await setRegistryFault(app.appName, { status: 503 });
    await app.loseContainer(SECOND, 'game');
    await app.loseContainer(FIRST, 'game');

    await app.waitForStayed(FIRST, mark);
    expect(await Promise.all(HOLDERS.map(app.installedOn)), 'both holders keep the app').to.deep.equal([true, true]);

    await clearRegistryFaults();
    const runner = await app.waitForOneRunsAll();
    expect(await app.read(runner, 'game', 'game.txt')).to.equal('game');
    await app.holdsFor(20000, Object.fromEntries(HOLDERS.map((i) => [i, i === runner ? ['game'] : []])));
  });

  it('a standby takes over an app that has written nothing', async function () {
    this.timeout(1200000);
    const app = apps.empty;
    const mark = client(FIRST).getLastEventId();
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    await app.loseContainer(FIRST, 'game');
    await app.waitForRunsAll(SECOND);
    expect(app.handedOver(FIRST, mark)).to.have.lengthOf(1);
  });

  it('a standby takes over an app whose only data is an empty file, once it has the file', async function () {
    this.timeout(1200000);
    const app = apps.blank;
    const mark = client(FIRST).getLastEventId();
    await app.write(FIRST, 'game', 'whitelist.txt', '');
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    await app.loseContainer(FIRST, 'game');
    await app.waitForRunsAll(SECOND);
    expect(app.handedOver(FIRST, mark)).to.have.lengthOf(1);
    await waitFor(async () => (await app.read(SECOND, 'game', 'whitelist.txt')) === '', {
      timeout: 60000, interval: 2000, label: 'the empty file is on the new primary',
    });
    expect(await app.read(FIRST, 'game', 'whitelist.txt'), 'and still on the old one').to.equal('');
  });

  it('one holder runs the app when the rebuild works while it is being handed over', async function () {
    this.timeout(1200000);
    const app = apps.blip;
    const mark = client(FIRST).getLastEventId();
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    await app.write(FIRST, 'game', 'blip.txt', 'blip');
    await app.loseContainer(FIRST, 'game');
    await app.waitForHandedOver(FIRST, mark);
    await openRegistryApart(client(FIRST).container);

    const runner = await app.waitForOneRunsAll();
    await app.holdsFor(30000, Object.fromEntries(HOLDERS.map((i) => [i, i === runner ? ['game'] : []])));
    await waitFor(async () => (await app.read(runner, 'game', 'blip.txt')) === 'blip', {
      timeout: 60000, interval: 2000, label: 'the last write is on the holder that runs it',
    });
  });
});
