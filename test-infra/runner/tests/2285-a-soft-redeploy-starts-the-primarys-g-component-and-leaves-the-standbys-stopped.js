// weight: heavy
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor, waitHolding } from '../framework/wait.js';
import { isDaemonUp, isFolderSynced, getFolderConfig } from '../framework/syncthing-real.js';
import { gComponent, watchGComponents } from '../framework/g-components.js';
import { listAppContainers } from '../framework/container.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A soft redeploy of an app with one single-writer (g:) component, on real
// syncthing daemons, run on each of its two holders in turn.
//
// The redeploy replaces the container and leaves the new one created: the
// election's decision for the node stands, and the reconciler carries it out
// once the redeploy lets the app go. On the primary the component runs again
// before the reconciler's next sweep of every component (`reconciler:swept`),
// which in production is an hour away and here comes with every announcement.
// On the standby it stays stopped, through a sweep and the election passes
// after it.

const APP_UID = 1000;

describe('a soft redeploy starts the primary\'s g: component', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2egredeploy${Date.now()}`;
  const PRIMARY = 1;
  const STANDBY = 2;
  const HOLDERS = [PRIMARY, STANDBY];
  const DB = `db_${appName}`;

  const client = (i) => env.clients[i];
  const { folderOf, oneHolderAtMost, holdsFor } = watchGComponents(() => env, {
    appName, components: ['db'], holders: HOLDERS,
  });
  const ownerAuth = async (i) => (await authenticate(client(i).url, appOwnerKey())).zelidauth;
  const after = (i, from) => client(i).getEventBuffer().filter((e) => e.id > from);
  const redeployEnded = (i, from) => client(i).waitForEvent('app:softRedeployed', (d) => d?.name === appName, 60000, { afterId: from });

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1 },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await pushTestApp(appName, 'v1', 'gredeploy', { user: APP_UID });
    const app = await buildSeedableApp({
      env, name: appName, instances: HOLDERS.length, compose: [gComponent(appName, 'db')],
    });
    await installOnNodes(env, app, [PRIMARY]);
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].includes('db'), {
      timeout: 300000, interval: 3000, label: 'the primary runs db',
    });
    await installOnNodes(env, app, [STANDBY]);
    await waitFor(() => isFolderSynced(client(STANDBY), folderOf('db')), {
      timeout: 300000, interval: 3000, label: 'the standby has the primary\'s db data',
    });
    await holdsFor(15000, { [PRIMARY]: ['db'], [STANDBY]: [] });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('runs the primary\'s g: component again before the reconciler\'s next sweep', async function () {
    this.timeout(300000);
    const from = client(PRIMARY).getLastEventId();
    await client(PRIMARY).redeployApp(appName, await ownerAuth(PRIMARY));

    const outcome = await redeployEnded(PRIMARY, from);
    expect(outcome.data.outcome, 'canary: the primary redeployed the app').to.equal('installed');
    const started = await client(PRIMARY).waitForEvent('reconciler:actuated', (d) => d?.identifier === DB
      && d?.action === 'started', 120000, { afterId: outcome.id });
    const swept = after(PRIMARY, outcome.id).find((e) => e.event === 'reconciler:swept');
    expect(swept?.id ?? Infinity, 'the primary started db only after a sweep').to.be.above(started.id);
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].includes('db'), {
      timeout: 60000, interval: 3000, label: 'the primary runs db',
    });
  });

  it('keeps the standby\'s g: component stopped through a sweep after a redeploy', async function () {
    this.timeout(300000);
    const from = client(STANDBY).getLastEventId();
    await client(STANDBY).redeployApp(appName, await ownerAuth(STANDBY));

    const outcome = await redeployEnded(STANDBY, from);
    expect(outcome.data.outcome, 'canary: the standby redeployed the app').to.equal('installed');
    const containers = await listAppContainers(client(STANDBY).container);
    expect(containers.some((c) => c.name === folderOf('db')), 'canary: the standby holds a db container').to.equal(true);
    await client(STANDBY).waitForEvent('reconciler:swept', () => true, 120000, { afterId: outcome.id });
    await holdsFor(30000, { [PRIMARY]: ['db'], [STANDBY]: [] });
    expect((await getFolderConfig(client(STANDBY), folderOf('db')))?.type, 'the standby\'s db folder').to.equal('receiveonly');
  });
});
