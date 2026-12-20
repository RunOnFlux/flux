// weight: heavy
/*
 * A FluxOS restart in the middle of an app's removal is not called tampering, and
 * the removal finishes.
 *
 * App on node 0 runs web and db. Its removal is held at removal:beforeRowDelete,
 * its containers, volumes and runtime records gone and its row still in place, and
 * FluxOS is restarted there. The row names both components, so the startup volume
 * check and the reconciler find their volumes missing; FluxOS deleted them, so
 * neither records a tampering event. The node then finishes the removal.
 *
 * DRIVEN BY BLOCKS: a restarted node builds its app registry on its first blocks
 * and removes every app if that takes longer than system.bootSyncTimeoutMs, so the
 * chain is driven until it has.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { getAppContainerId, restartFluxos } from '../framework/container.js';
import { waitFor } from '../framework/wait.js';
import { driveUntil } from '../framework/daemon-control.js';
import { dbClient } from '../framework/db-client.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { authenticate } from '../auth.js';
import { fluxTeamKey } from '../framework/keys.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 0;
const BEFORE_ROW_DELETE = 'removal:beforeRowDelete';
// the registry is built on the first block a restarted node processes
const REGISTRY_BUILT_BLOCKS = 10;
// a removal that stopped part way is run again within a minute
const REMOVAL_FINISHED_MS = 300000;

// Skipped: a removal cut short by a restart is neither resumed nor told from
// tampering - its runtime records go before its row, and the retry that finishes a
// stalled removal is held in memory. The change that records a removal as owed and
// resumes it at boot turns this on.
describe.skip('2284: a removal cut short by a restart finishes and is not tampering', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2erestartrm${Date.now()}`;
  const subject = () => env.clients[SUBJECT];
  const containerOf = (component) => getAppContainerId(subject().container, appName, component);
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

  let restarted;
  let since;

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({ hookCtx: this, nodes: 2, tickerAutostart: false });
    await bootAndPeer(env);
    await pushImage(appName, 'v1');
    const app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [component('web'), component('db')],
    });
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => Boolean(await containerOf('web')) && Boolean(await containerOf('db')), {
      timeout: 180000, interval: 2000, label: 'web and db run before the removal',
    });

    const from = subject().getLastEventId();
    await subject().holdCheckpoint(BEFORE_ROW_DELETE, appName);
    const auth = await authenticate(subject().url, fluxTeamKey());
    subject().removeAppLocally(appName, auth.zelidauth).catch(() => null);
    await subject().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_ROW_DELETE && d.key === appName, 180000, { afterId: from });
    expect(await containerOf('db'), 'fixture: the removal held with db still running').to.equal(null);
    expect(await dbClient(SUBJECT + 1).localApp(appName), 'fixture: the removal deleted its row before the hold').to.not.equal(null);

    since = Date.now();
    restarted = subject().getLastEventId();
    await restartFluxos(subject().container);
    await driveUntil(subject(), async () => (await subject().getTestState('orchestrator'))?.appDatabase === true, {
      blocks: REGISTRY_BUILT_BLOCKS, label: 'the restarted node builds its app registry',
    });
  });

  afterTeardown(async function () {
    await subject()?.releaseAllCheckpoints().catch(() => {});
    await env?.teardown();
  });

  it('records no tampering for the components it had taken down', async function () {
    this.timeout(300000);
    // The row still names db: the reconciler has looked at its volume.
    await subject().waitForEvent('reconciler:actuated', (d) => d.identifier === `db_${appName}` && d.action === 'volumeUnavailable', 180000, { afterId: restarted });
    const recorded = (await dbClient(SUBJECT + 1).tamperingEvents(appName))
      .filter((e) => Date.parse(e.lastSeen) >= since);
    expect(recorded, `FluxOS called its own removal tampering: ${JSON.stringify(recorded)}`).to.have.lengthOf(0);
  });

  it('finishes the removal', async function () {
    this.timeout(REMOVAL_FINISHED_MS + 60000);
    await waitFor(async () => (await dbClient(SUBJECT + 1).localApp(appName)) === null, {
      timeout: REMOVAL_FINISHED_MS, interval: 5000, label: 'the node deletes the row of the app it was removing',
    });
  });
});
