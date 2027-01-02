// weight: heavy
/*
 * An app with a g: component and one whose data does not sync. The unsynced one cannot run on
 * the primary, whose g: component is healthy: the app is broken there, and the primary hands it
 * to a holder that can run all of it.
 *
 *   its volume does not mount          the standby takes the app over
 *   its container cannot be rebuilt    the same
 *   the standby cannot run it either   nothing moves, and the g: component runs on; the app goes
 *                                      once the standby can run it
 */
import { describe, it, before, beforeEach } from 'mocha';
import { expect } from 'chai';
import { closeRegistryApart, openRegistryApart } from '../framework/registry-helper.js';
import { resetFdm } from '../framework/fdm-control.js';
import {
  bootHandoverFleet, createHandoverFleet, placeHandoverApp, FIRST, SECOND, HOLDERS,
} from '../framework/handover-fleet.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a primary with a component that does not sync and cannot run', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const apps = {};
  const client = (i) => env.clients[i];

  before(async function () {
    this.timeout(1500000);
    env = await createHandoverFleet({ hookCtx: this });
    await bootHandoverFleet(env);
    await Promise.all(['volume', 'image', 'neither'].map(async (key) => {
      apps[key] = await placeHandoverApp(env, `e2e${key}${stamp}`, ['game'], { unsynced: ['cache'] });
    }));
  });

  beforeEach(async function () {
    this.timeout(60000);
    await Promise.all(HOLDERS.map((i) => openRegistryApart(client(i).container)));
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  const goes = async (app, mark, reason) => {
    await app.waitForRunsAll(SECOND);
    const [handedOver] = app.handedOver(FIRST, mark);
    expect(handedOver?.cannotRun).to.have.lengthOf(1);
    expect(handedOver.cannotRun[0].identifier).to.equal(`cache_${app.appName}`);
    expect(handedOver.cannotRun[0].reason).to.match(reason);
    expect(await app.read(SECOND, 'game', 'last.txt'), 'the last write').to.equal('last');
    expect(await app.installedOn(FIRST), 'the old primary keeps the app').to.equal(true);
  };

  it('hands the app over when its volume does not mount', async function () {
    this.timeout(1200000);
    const app = apps.volume;
    const mark = client(FIRST).getLastEventId();
    await app.write(FIRST, 'game', 'last.txt', 'last');
    await app.loseVolume(FIRST, 'cache');
    await goes(app, mark, /^candidate_path_unreadable/);
  });

  it('hands the app over when its container cannot be rebuilt', async function () {
    this.timeout(1200000);
    const app = apps.image;
    const mark = client(FIRST).getLastEventId();
    await app.write(FIRST, 'game', 'last.txt', 'last');
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    await app.loseContainer(FIRST, 'cache');
    await goes(app, mark, /^container_not_rebuilt$/);
  });

  it('keeps the app while the standby cannot run it either', async function () {
    this.timeout(1200000);
    const app = apps.neither;
    const mark = client(FIRST).getLastEventId();
    await app.loseVolume(SECOND, 'cache');
    await app.loseVolume(FIRST, 'cache');
    await app.waitForStayed(FIRST, mark, async () => {
      expect(await app.runningOn(FIRST), 'the g: component runs on').to.deep.equal(['game']);
    });

    await app.giveVolumeBack(SECOND, 'cache');
    await app.waitForRunsAll(SECOND, 420000);
  });
});
