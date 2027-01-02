// weight: heavy
/*
 * An app with two g: components loses the container of one on its primary, which cannot
 * rebuild it while the other goes on running. One node runs them all, so the primary hands
 * over both or neither: both once a holder can start both, and neither while none can - the
 * one that runs then goes on running.
 *
 *   the standby can start both         db stops, and the standby runs db and web
 *   the standby cannot start web       db runs on; the whole app runs on one holder once
 *                                      the registry answers
 *   the owner stopped db on the        nobody else may start the app: nothing moves, and it is
 *   primary                            handed over once the owner starts db
 *
 * At no point do two nodes run any of the app's g: components (g-components.js).
 */
import { describe, it, before, beforeEach } from 'mocha';
import { expect } from 'chai';
import { closeRegistryApart, openRegistryApart } from '../framework/registry-helper.js';
import { clearRegistryFaults, setRegistryFault } from '../framework/external-http-control.js';
import { assertNoEvent } from '../framework/wait.js';
import { resetFdm } from '../framework/fdm-control.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import {
  bootHandoverFleet, createHandoverFleet, placeHandoverApp, FIRST, SECOND, HOLDERS,
} from '../framework/handover-fleet.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const COMPONENTS = ['db', 'web'];

describe('a primary that cannot rebuild one of several g: components', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const apps = {};
  const client = (i) => env.clients[i];

  before(async function () {
    this.timeout(1500000);
    env = await createHandoverFleet({ hookCtx: this });
    await bootHandoverFleet(env);
    await Promise.all(['both', 'neither', 'locked'].map(async (key) => {
      apps[key] = await placeHandoverApp(env, `e2e${key}${stamp}`, COMPONENTS);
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

  it('hands over both to a holder that can start both', async function () {
    this.timeout(1200000);
    const app = apps.both;
    const mark = client(FIRST).getLastEventId();
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    await app.write(FIRST, 'web', 'last.txt', 'web-last');
    await app.write(FIRST, 'db', 'last.txt', 'db-last');
    await app.loseContainer(FIRST, 'web');

    await app.waitForRunsAll(SECOND);
    expect(app.handedOver(FIRST, mark).map((d) => d.cannotRun)).to.deep.equal([[{ identifier: `web_${app.appName}`, reason: 'container_not_rebuilt' }]]);
    await app.holdsFor(20000, { [FIRST]: [], [SECOND]: COMPONENTS });
    expect(await Promise.all(COMPONENTS.map((name) => app.read(SECOND, name, 'last.txt'))), 'the last writes of both')
      .to.deep.equal(['db-last', 'web-last']);
    expect(await Promise.all(COMPONENTS.map((name) => app.folderType(FIRST, name)))).to.deep.equal(['receiveonly', 'receiveonly']);
  });

  it('hands over neither while no holder can start both, and the one that runs goes on', async function () {
    this.timeout(1200000);
    const app = apps.neither;
    const mark = client(FIRST).getLastEventId();
    await setRegistryFault(app.appName, { status: 503 });
    await app.loseContainer(SECOND, 'web');
    await app.loseContainer(FIRST, 'web');

    await app.waitForStayed(FIRST, mark, async () => {
      expect(await app.runningOn(FIRST), 'db runs on').to.deep.equal(['db']);
    });

    await clearRegistryFaults();
    const runner = await app.waitForOneRunsAll();
    expect(await Promise.all(COMPONENTS.map((name) => app.read(runner, name, `${name}.txt`))), 'the data of both').to.deep.equal(COMPONENTS);
  });

  it('hands over neither while its owner has one stopped on the primary, and both once it is started', async function () {
    this.timeout(1200000);
    const app = apps.locked;
    const owner = async (action) => {
      const { zelidauth } = await authenticate(client(FIRST).url, appOwnerKey());
      const answer = await client(FIRST).appControl(action, `db_${app.appName}`, zelidauth);
      expect(answer.data?.status, `${action}: ${JSON.stringify(answer.data)}`).to.equal('success');
    };
    await owner('appstop');
    const mark = client(FIRST).getLastEventId();
    await closeRegistryApart(client(FIRST).container, 'REJECT');
    await app.loseContainer(FIRST, 'web');

    await assertNoEvent(client(FIRST), 'masterSlave:handedOver', (d) => d.appName === app.appName, 20000, { afterId: mark });
    expect(await app.oneHolderAtMost(), 'its owner\'s stop keeps the app on the primary').to.deep.equal({ [FIRST]: [], [SECOND]: [] });

    await owner('appstart');
    await app.waitForRunsAll(SECOND, 420000);
    expect(app.handedOver(FIRST, mark)).to.have.lengthOf(1);
  });
});
