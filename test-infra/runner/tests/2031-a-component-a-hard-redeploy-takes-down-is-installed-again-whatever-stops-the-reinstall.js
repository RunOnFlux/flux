// weight: heavy
/*
 * A component a hard redeploy has taken down is installed again on a new volume
 * whatever stops its reinstall.
 *
 * App on node 1 runs web and db. The owner hard-redeploys db, which removes db's
 * container and volume; the redeploy is held at redeploy:afterTeardown, before db
 * is installed again, and FluxOS is restarted there. The reconciler finds db's
 * volume owed and installs db on a new one. web runs in the same container
 * throughout.
 *
 * A restart is one way a reinstall stops; an install that fails before its volume
 * is made leaves the same state, and is handed to the same reconciler.
 *
 * A restarted node builds its app registry on its first blocks and removes every
 * app if that takes longer than system.bootSyncTimeoutMs, so the chain is driven
 * until it has. The image update check never runs.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer, getAppContainerId, restartFluxos } from '../framework/container.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const A_DAY_MS = 24 * 60 * 60 * 1000;
const AFTER_TEARDOWN = 'redeploy:afterTeardown';
// the registry is built on the first block a restarted node processes
const REGISTRY_BUILT_BLOCKS = 10;
// the reconciler takes a component up on its first pass after the registry is built
const INSTALLED_MS = 300000;

describe('2031: a component a hard redeploy takes down is installed again whatever stops the reinstall', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2ehardcomp${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const node = () => subject().container;
  const containerOf = (component) => getAppContainerId(node(), appName, component);
  // db's volume image's filesystem UUID, or '' when it has none
  const volumeUuid = async () => (await execInContainer(node(),
    `image=$(find / -not -path '/proc/*' -name 'fluxdb_${appName}FLUXFSVOL' 2>/dev/null | head -1); [ -n "$image" ] && blkid -c /dev/null -o value -s UUID "$image"; true`)).stdout.trim();
  const component = (name) => ({
    name,
    description: `${name} component`,
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
    ports: [],
    domains: [],
    environmentParameters: [],
    commands: [],
    containerPorts: [],
    containerData: '/data',
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });

  let web;
  let dbVolume;
  let restarted;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { imageUpdateInitialDelayMinMs: A_DAY_MS, imageUpdateInitialDelayMaxMs: A_DAY_MS + 1 } },
    });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const installed = subject().getLastEventId();
    await installOnNodes(env, await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('web'), component('db')],
    }), [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf('web')) && Boolean(await containerOf('db')), {
      timeout: 180000, interval: 2000, label: 'web and db run',
    });
    // Both have run here: an app none of whose components has run here is a failed
    // install, which a failed recreate removes.
    await Promise.all(['web', 'db'].map((name) => subject().waitForEvent('reconciler:actuated',
      (d) => d.identifier === `${name}_${appName}` && d.action === 'firstRunProven', 180000, { afterId: installed })));
    web = await containerOf('web');
    dbVolume = await volumeUuid();
    expect(dbVolume, 'fixture: db has no volume').to.not.equal('');
    await stopTicker();

    const mark = subject().getLastEventId();
    await subject().holdCheckpoint(AFTER_TEARDOWN, appName);
    const ownerAuth = (await authenticate(subject().url, appOwnerKey())).zelidauth;
    // answered only when the redeploy ends, which the restart below cuts short
    subject().redeployComponent(appName, 'db', ownerAuth, { force: true }).catch(() => {});
    await subject().waitForEvent('checkpoint:held', (d) => d.name === AFTER_TEARDOWN && d.key === appName, 180000, { afterId: mark });
    expect(await containerOf('db'), 'fixture: db was not taken down').to.equal(null);
    expect(await volumeUuid(), 'fixture: db\'s volume was not removed').to.equal('');

    restarted = subject().getLastEventId();
    await restartFluxos(node());
    await driveUntil(subject(), async () => (await subject().getTestState('orchestrator'))?.appDatabase === true, {
      blocks: REGISTRY_BUILT_BLOCKS, label: 'the restarted node builds its app registry',
    });
  });

  afterTeardown(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('finds db\'s volume owed', async function () {
    this.timeout(300000);
    const looked = await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `db_${appName}`
      && ['volumeUnavailable', 'volumeOwed'].includes(d.action), 180000, { afterId: restarted });
    expect(looked.data.action, `db's volume, which its hard redeploy removed, is not owed: ${JSON.stringify(looked.data)}`).to.equal('volumeOwed');
  });

  it('installs db on a new volume, web in its container throughout', async function () {
    this.timeout(INSTALLED_MS + 60000);
    await waitFor(async () => Boolean(await containerOf('db')), {
      timeout: INSTALLED_MS, interval: 5000, label: 'the reconciler installs db',
    });
    const newVolume = await volumeUuid();
    expect(newVolume, 'db runs with no volume').to.not.equal('');
    expect(newVolume, 'db came back on the volume its hard redeploy removed').to.not.equal(dbVolume);
    expect(await containerOf('web'), 'web was not kept').to.equal(web);
  });
});
