// weight: heavy
/*
 * An app a hard redeploy takes down is installed again: its room is decided and
 * reserved once, before it comes down.
 *
 * A component is counted at its hdd plus the 2 GB its volume carries here
 * (hddFileSystemMinimum 2, defaultSwap 0). Both subjects are cumulus nodes with 25 GB
 * for apps: a 240 GB disk, 228 usable, 203 reserved.
 *
 * - Node 2 runs RESIDENT (hdd 10, 12 counted). Its redeploy is held with the app down
 *   and its row still there, and NEWCOMER, three components of hdd 4, is asked for:
 *   12 GB of its own, 18 counted, against the 13 RESIDENT leaves. Compared by its own
 *   12 it would be let in and counted at 18, leaving 7 for RESIDENT's 10. It is held
 *   at install:afterAdmission, so if it is let in it has its room when RESIDENT is
 *   installed again.
 * - Node 3 runs OVERSIZE (three components of hdd 4, 18 counted), and restarts with 15
 *   GB for apps, so it is over its limit by an app it already holds. Boot counts an
 *   app's overhead once, 14 here, and keeps it. A new app of 1 GB is refused there,
 *   which shows the node over its limit; OVERSIZE, redeployed at its own size, is not.
 *
 * The app swap pool's part in the same decision is 5404's.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import {
  crashFluxos, getAppContainerId, patchConfigAtNextStart, releaseFluxos, restoreStartConfig,
} from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { dbClient } from '../framework/db-client.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const CONTESTED = 1;
const OVER_LIMIT = 2;
const roomFor = (gb) => ({ lockedSystemResources: { hdd: 0, extrahdd: 228 - gb } });
const BEFORE_SPAWN = 'spawner:beforeInstall';
const BEFORE_ROW_DELETE = 'removal:beforeRowDelete';
const AFTER_ADMISSION = 'install:afterAdmission';
const NO_ROOM = 'Insufficient space on Flux Node to spawn an application';

describe('2045: an app a hard redeploy takes down is installed again', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const names = {
    resident: `e2eresident${stamp}`, newcomer: `e2enewcomer${stamp}`, oversize: `e2eoversize${stamp}`, small: `e2esmall${stamp}`,
  };
  const apps = {};
  const client = (index) => env.clients[index];
  const teamAuth = async (index) => (await authenticate(client(index).url, fluxTeamKey())).zelidauth;
  const component = (appName, name, hdd) => ({
    name,
    description: `${name} of the redeploy room app`,
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts: [80],
    containerData: '/tmp',
    cpu: 0.1,
    ram: 100,
    hdd,
    repoauth: '',
  });
  const THREE = ['web', 'db', 'worker'];
  const containersOf = (index, appName, components) => Promise.all(
    components.map((name) => getAppContainerId(client(index).container, appName, name)),
  );
  const runs = (index, appName, components) => waitFor(
    async () => (await containersOf(index, appName, components)).every(Boolean),
    { timeout: 240000, interval: 2000, label: `every component of ${appName} runs` },
  );
  const holds = async (index, appName) => Boolean(await dbClient(index + 1).localApp(appName));

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      nodeTiers: { [CONTESTED + 1]: 'CUMULUS', [OVER_LIMIT + 1]: 'CUMULUS' },
      nodeConfigOverrides: { [CONTESTED]: roomFor(25), [OVER_LIMIT]: roomFor(25) },
    });
    await bootAndPeer(env);

    const composes = {
      resident: [component(names.resident, 'web', 10)],
      newcomer: THREE.map((name) => component(names.newcomer, name, 4)),
      oversize: THREE.map((name) => component(names.oversize, name, 4)),
      small: [component(names.small, 'web', 1)],
    };
    await Promise.all(Object.entries(composes).map(async ([key, compose]) => {
      await pushImage(names[key], 'v1');
      apps[key] = await buildSeedableApp({
        env, name: names[key], instances: 1, compose,
      });
    }));
    await installOnNodes(env, apps.resident, [CONTESTED], { timeout: 240000 });
    await installOnNodes(env, apps.oversize, [OVER_LIMIT], { timeout: 240000 });
    await runs(CONTESTED, names.resident, ['web']);
    await runs(OVER_LIMIT, names.oversize, THREE);
  });

  afterTeardown(async function () {
    this.timeout(120000);
    await Promise.all((env?.clients ?? []).map((each) => each.releaseAllCheckpoints().catch(() => {})));
    if (env) await restoreStartConfig(client(OVER_LIMIT).container).catch(() => {});
    await env?.teardown();
  });

  it('beside an app asked for while it was down, which is declined for the room it holds', async function () {
    this.timeout(600000);
    const node = client(CONTESTED);
    const auth = await teamAuth(CONTESTED);
    const [before] = await containersOf(CONTESTED, names.resident, ['web']);
    await node.holdCheckpoint(BEFORE_SPAWN, names.newcomer);
    await deliverApp(env, apps.newcomer, [CONTESTED]);
    await node.holdCheckpoint(BEFORE_ROW_DELETE, names.resident);
    await node.holdCheckpoint(AFTER_ADMISSION, names.newcomer);

    const mark = node.getLastEventId();
    const redeploying = node.redeployApp(names.resident, auth, { force: true }).catch(() => null);
    await node.waitForEvent('checkpoint:held', (d) => d.name === BEFORE_ROW_DELETE && d.key === names.resident, 240000, { afterId: mark });

    const installing = node.installAppLocally(names.newcomer, auth).catch((error) => error.message);
    const answer = await Promise.race([
      installing,
      node.waitForEvent('checkpoint:held', (d) => d.name === AFTER_ADMISSION && d.key === names.newcomer, 240000, { afterId: mark })
        .then(() => 'admitted'),
    ]);
    await node.releaseCheckpoint(BEFORE_ROW_DELETE, names.resident);
    const rebuilt = await node.waitForEvent('app:rebuilt', (d) => d.name === names.resident, 300000, { afterId: mark });
    await redeploying;
    await node.releaseCheckpoint(AFTER_ADMISSION, names.newcomer);
    await installing;

    expect(rebuilt.data.outcome, 'the app its redeploy took down').to.equal('installed');
    expect(answer, 'the app asked for meanwhile').to.include(NO_ROOM);
    await runs(CONTESTED, names.resident, ['web']);
    const [after] = await containersOf(CONTESTED, names.resident, ['web']);
    expect(after, 'the redeploy took nothing down').to.not.equal(before);
    expect(await holds(CONTESTED, names.newcomer)).to.equal(false);
  });

  it('on a node over its limit, at the size it has', async function () {
    this.timeout(900000);
    const node = client(OVER_LIMIT);
    let mark = node.getLastEventId();
    await crashFluxos(node.container, { hold: true });
    await patchConfigAtNextStart(node.container, roomFor(15));
    await releaseFluxos(node.container, { readyTimeoutMs: 180000 });
    await node.waitForEvent('boot:settled', () => true, 240000, { afterId: mark });
    expect(await holds(OVER_LIMIT, names.oversize), 'boot kept the app').to.equal(true);

    const auth = await teamAuth(OVER_LIMIT);
    await deliverApp(env, apps.small, [OVER_LIMIT]);
    expect(await node.installAppLocally(names.small, auth), 'a new app of 1 GB').to.include(NO_ROOM);

    const before = await containersOf(OVER_LIMIT, names.oversize, THREE);
    mark = node.getLastEventId();
    await node.redeployApp(names.oversize, auth, { force: true });
    const rebuilt = await node.waitForEvent('app:rebuilt', (d) => d.name === names.oversize, 300000, { afterId: mark });
    expect(rebuilt.data.outcome).to.equal('installed');
    await runs(OVER_LIMIT, names.oversize, THREE);
    const after = await containersOf(OVER_LIMIT, names.oversize, THREE);
    expect(after.filter((id) => before.includes(id)), 'components the redeploy did not rebuild').to.have.lengthOf(0);
  });
});
