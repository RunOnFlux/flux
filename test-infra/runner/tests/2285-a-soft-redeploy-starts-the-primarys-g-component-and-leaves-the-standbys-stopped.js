// weight: heavy
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import {
  appNetwork, containerState, listenerComponent, networkId, pushListener,
} from '../framework/app-networks.js';
import { electMaster } from '../framework/fdm-control.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { waitFor, waitHolding } from '../framework/wait.js';
import { isDaemonUp, isFolderSynced, getFolderConfig } from '../framework/syncthing-real.js';
import { gComponent, watchGComponents } from '../framework/g-components.js';
import { blockPeerAccess, listAppContainers, unblockPeerAccess } from '../framework/container.js';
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
// with no sweep of every component (`reconciler:swept`) to start it: in
// production the sweep is an hour away, and here it comes with every
// announcement, so the primary's announcement cycle is held where it has swept
// and not yet sent. The hold ends well inside the life of the primary's last
// announcement (locationTtlS). On the standby the component stays stopped,
// through a sweep and the election passes after it.
//
// The primary's stop is held once docker has stopped the container until the
// node has handled the container's die event, so the die is taken as the
// redeploy's own stop and queues nothing. That is the order a container that
// takes its time over SIGTERM gives; the test image exits at once, and its die
// otherwise arrives after the stop has settled and queues a pass of its own.
//
// The app is linked to `guest`, which both holders run. The app moves to the other
// holder, and a hard redeploy of guest on the former primary makes guest's network again
// while db is stopped there. Docker keeps a connection by the network's id once a start
// has used it, so only a standby whose db has run holds the one that is gone. The app is
// then removed from the other holder, and the former primary, elected, runs db again.

const APP_UID = 1000;
const API_PORT = 16127;

describe('a soft redeploy starts the primary\'s g: component', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2egredeploy${Date.now()}`;
  const guest = `e2egguest${Date.now()}`;
  const PRIMARY = 1;
  const STANDBY = 2;
  const HOLDERS = [PRIMARY, STANDBY];
  const DB = `db_${appName}`;
  const STOP_SETTLED = 'container:stoppedBeforeSettled';
  const ANNOUNCING = 'apps:beforeAnnouncementSent';

  const client = (i) => env.clients[i];
  const {
    folderOf, runningOn, oneHolderAtMost, holdsFor,
  } = watchGComponents(() => env, {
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

    const guestApp = await buildSeedableApp({
      env, name: guest, instances: HOLDERS.length, compose: [listenerComponent('api', await pushListener(guest))],
    });
    await installOnNodes(env, guestApp, HOLDERS);

    await pushTestApp(appName, 'v1', 'gredeploy', { user: APP_UID });
    const app = await buildSeedableApp({
      env, name: appName, instances: HOLDERS.length, compose: [gComponent(appName, 'db')], description: `networkWith:[${guest}]`,
    });
    const installed = client(PRIMARY).getLastEventId();
    await installOnNodes(env, app, [PRIMARY]);
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].includes('db'), {
      timeout: 300000, interval: 3000, label: 'the primary runs db',
    });
    // A component whose first run is not yet proven has a pass booked for when it
    // will be; the one this app has run here for long enough has none.
    await client(PRIMARY).waitForEvent('reconciler:actuated', (d) => d?.identifier === DB && d?.action === 'firstRunProven', 180000, { afterId: installed });
    await installOnNodes(env, app, [STANDBY]);
    await waitFor(() => isFolderSynced(client(STANDBY), folderOf('db')), {
      timeout: 300000, interval: 3000, label: 'the standby has the primary\'s db data',
    });
    await holdsFor(15000, { [PRIMARY]: ['db'], [STANDBY]: [] });
  });

  afterEach(async function () {
    await Promise.all((env?.clients ?? []).map((c) => c.releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('runs the primary\'s g: component again before the reconciler\'s next sweep', async function () {
    this.timeout(300000);
    const auth = await ownerAuth(PRIMARY);
    const dieSkipped = () => client(PRIMARY).getDecisionCount('containerEvents:die', folderOf('db'), 'skippedStopping');
    const skippedBefore = await dieSkipped();
    const parkedFrom = client(PRIMARY).getLastEventId();
    await client(PRIMARY).holdCheckpoint(ANNOUNCING);
    await client(PRIMARY).waitForEvent('checkpoint:held', (d) => d?.name === ANNOUNCING, 60000, { afterId: parkedFrom });
    await client(PRIMARY).holdCheckpoint(STOP_SETTLED, folderOf('db'));
    const from = client(PRIMARY).getLastEventId();
    const redeploy = client(PRIMARY).redeployApp(appName, auth);
    redeploy.catch(() => {});
    await client(PRIMARY).waitForEvent('checkpoint:held', (d) => d?.name === STOP_SETTLED && d?.key === folderOf('db'), 120000, { afterId: from });
    await waitFor(async () => (await dieSkipped()) > skippedBefore, {
      timeout: 60000, interval: 500, label: 'the primary took db\'s die as its own stop\'s',
    });
    await client(PRIMARY).releaseCheckpoint(STOP_SETTLED, folderOf('db'));
    await redeploy;

    const outcome = await redeployEnded(PRIMARY, from);
    expect(outcome.data.outcome, 'canary: the primary redeployed the app').to.equal('installed');
    const started = await client(PRIMARY).waitForEvent('reconciler:actuated', (d) => d?.identifier === DB
      && d?.action === 'started', 20000, { afterId: outcome.id }).catch(() => null);
    expect(after(PRIMARY, parkedFrom).filter((e) => e.event === 'reconciler:swept' && e.id > from), 'canary: a sweep ran while announcements were held').to.deep.equal([]);
    expect(started, 'the primary did not start db with no sweep to start it').to.not.equal(null);
    await client(PRIMARY).releaseCheckpoint(ANNOUNCING);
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
    const containers = await listAppContainers(client(STANDBY).container, { all: true });
    expect(containers.some((c) => c.name === folderOf('db')), 'canary: the standby holds a db container').to.equal(true);
    await client(STANDBY).waitForEvent('reconciler:swept', () => true, 120000, { afterId: outcome.id });
    await holdsFor(30000, { [PRIMARY]: ['db'], [STANDBY]: [] });
    expect((await getFolderConfig(client(STANDBY), folderOf('db')))?.type, 'the standby\'s db folder').to.equal('receiveonly');
  });

  it('runs the g: component on a former primary elected again after its linked app\'s network was made again', async function () {
    this.timeout(900000);
    const former = client(PRIMARY).container;
    // A standby that cannot reach the running primary takes over when FDM names it.
    const cut = await blockPeerAccess(former, [client(STANDBY).ip], API_PORT);
    try {
      await electMaster(appName, client(STANDBY).ip);
      await waitFor(async () => (await runningOn(STANDBY)).includes('db') && !(await runningOn(PRIMARY)).includes('db'), {
        timeout: 300000, interval: 3000, label: 'the app runs on the other holder',
      });
    } finally {
      await unblockPeerAccess(former, cut, API_PORT);
    }

    const id = await networkId(former, appNetwork(guest));
    await client(PRIMARY).redeployApp(guest, await ownerAuth(PRIMARY), { force: true });
    const made = await networkId(former, appNetwork(guest));
    expect(made, 'canary: guest has a network').to.be.a('string');
    expect(made, 'canary: guest\'s network was made again').to.not.equal(id);
    expect((await containerState(former, folderOf('db'))).networkIds[appNetwork(guest)], 'canary: db is still connected to the one that is gone').to.equal(id);

    const from = client(PRIMARY).getLastEventId();
    await client(STANDBY).removeAppLocally(appName, client(STANDBY).zelidauth);
    await electMaster(appName, client(PRIMARY).ip);
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].includes('db'), {
      timeout: 300000, interval: 3000, label: 'the former primary runs db',
    });
    expect(after(PRIMARY, from).filter((e) => e.event === 'reconciler:actuated' && e.data.identifier === DB && e.data.action === 'startFailed').map((e) => e.data.reason), 'no start of it failed').to.deep.equal([]);
    expect((await containerState(former, folderOf('db'))).networkIds[appNetwork(guest)], 'it is on the network guest has now').to.equal(made);
  });
});
