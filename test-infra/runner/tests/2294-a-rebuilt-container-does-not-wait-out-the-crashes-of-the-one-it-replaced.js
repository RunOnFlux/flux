// weight: heavy
/*
 * A container an owner's redeploy or update rebuilds starts at once, whatever wait
 * the crashes of the container it replaced had earned, and is paced again only for
 * crashes of its own. A container FluxOS recreates because it vanished keeps the wait.
 *
 * The ladder is two rungs here: a component's first crash is restarted at once and
 * its second owes WAIT_MS, longer than the suite watches for a start. So a start
 * inside START_MS can come only from a cleared ladder: no sweep, election pass or
 * booked pass starts a component still owing the wait.
 *
 * `db` is a single-writer (g:) component with a standby, on real syncthing: its
 * rebuilt container is created and left to the reconciler, which is where the wait is
 * served. `web`, of a second app, is not synced: an install starts its container
 * itself, so its ladder is read from how the new container's first crash is met.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { deliverApp } from '../framework/app-delivery.js';
import { waitFor, waitHolding, waitForReconcileActuated } from '../framework/wait.js';
import { driveUntil, stopTicker } from '../framework/daemon-control.js';
import { isDaemonUp, isFolderSynced } from '../framework/syncthing-real.js';
import { gComponent, watchGComponents } from '../framework/g-components.js';
import {
  crashAppContainer, getAppContainerId, killAppContainer, listAppContainers,
} from '../framework/container.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const APP_UID = 1000;
const PRIMARY = 1;
const STANDBY = 2;
const HOLDERS = [PRIMARY, STANDBY];
const WAIT_MS = 30 * 60 * 1000;
const START_MS = 60000;
// three update passes at the longest period (suite 85)
const UPDATE_PASS_BLOCKS = 108;

describe('a rebuilt container does not wait out old crashes', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const appName = `e2erebuiltg${stamp}`;
  const plainName = `e2erebuiltp${stamp}`;
  const DB = `db_${appName}`;
  const WEB = `web_${plainName}`;
  let app;

  const primary = () => env.clients[PRIMARY];
  const { folderOf, oneHolderAtMost, holdsFor } = watchGComponents(() => env, {
    appName, components: ['db'], holders: HOLDERS,
  });
  const ownerAuth = async (i) => (await authenticate(env.clients[i].url, appOwnerKey())).zelidauth;
  const isUp = async (component, name) => (await listAppContainers(primary().container))
    .some((c) => c.name === `flux${component}_${name}` && c.status?.startsWith('Up'));

  const answerSince = (identifier, from) => primary().waitForEvent('reconciler:actuated', (d) => d?.identifier === identifier
    && ['started', 'backoff'].includes(d?.action), START_MS, { afterId: from });
  // What the reconciler does about one crash of a running container.
  const crash = async (component, name) => {
    await waitFor(() => isUp(component, name), { timeout: START_MS, interval: 1000, label: `${component} runs before it is crashed` });
    const from = primary().getLastEventId();
    const killed = await crashAppContainer(primary().container, name, component);
    expect(killed.exitCode, `fixture: ${component} was killed (${killed.output})`).to.equal(0);
    return answerSince(`${component}_${name}`, from);
  };
  // A component that is down owes the wait already: nothing else keeps one down here.
  const oweTheWait = async (component, name) => {
    if (!(await isUp(component, name))) return;
    let answer = await crash(component, name);
    if (answer.data.action === 'started') answer = await crash(component, name);
    expect(answer.data.action, `fixture: ${component} owes a wait`).to.equal('backoff');
    expect(answer.data.waitMs, `fixture: ${component}'s wait outlasts the watch for its start`).to.be.greaterThan(10 * START_MS);
    expect(await isUp(component, name), `fixture: ${component} is down`).to.equal(false);
  };
  const startedSince = (identifier, from) => waitForReconcileActuated(primary(), identifier, 'started', START_MS, { afterId: from }).catch(() => null);

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, crashBackoffDelaysMs: [0, WAIT_MS] },
      },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c, i) => waitFor(() => isDaemonUp(c), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await pushTestApp(appName, 'v1', 'rebuiltg', { user: APP_UID });
    app = await buildSeedableApp({
      env, name: appName, instances: HOLDERS.length, compose: [gComponent(appName, 'db')],
    });
    const installed = primary().getLastEventId();
    await installOnNodes(env, app, [PRIMARY]);
    await waitHolding(async () => (await oneHolderAtMost())[PRIMARY].includes('db'), {
      timeout: 300000, interval: 3000, label: 'the primary runs db',
    });
    await waitForReconcileActuated(primary(), DB, 'firstRunProven', 180000, { afterId: installed });
    await installOnNodes(env, app, [STANDBY]);
    await waitFor(() => isFolderSynced(env.clients[STANDBY], folderOf('db')), {
      timeout: 300000, interval: 3000, label: 'the standby has the primary\'s db data',
    });

    await pushTestApp(plainName, 'v1', 'rebuiltp', { user: APP_UID });
    const plain = await buildSeedableApp({
      env, name: plainName, instances: 1, compose: [{ ...gComponent(plainName, 'web'), containerData: '/appdata' }],
    });
    await installOnNodes(env, plain, [PRIMARY]);
    await waitFor(() => isUp('web', plainName), { timeout: 180000, interval: 2000, label: 'web runs' });
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('starts a g: component on its primary once its app is redeployed', async function () {
    this.timeout(400000);
    await oweTheWait('db', appName);
    const from = primary().getLastEventId();
    await primary().redeployApp(appName, await ownerAuth(PRIMARY));
    const ended = await primary().waitForEvent('app:softRedeployed', (d) => d?.name === appName, START_MS, { afterId: from });
    expect(ended.data.outcome, 'canary: the app was redeployed').to.equal('installed');

    expect(await startedSince(DB, from), 'the rebuilt db was not started').to.not.equal(null);
    await holdsFor(15000, { [PRIMARY]: ['db'], [STANDBY]: [] });
  });

  it('paces the rebuilt container for its own crashes', async function () {
    this.timeout(300000);
    const first = await crash('db', appName);
    expect(first.data.action, 'the rebuilt db\'s first crash').to.equal('started');
    const second = await crash('db', appName);
    expect(second.data.action, 'the rebuilt db\'s second crash').to.equal('backoff');
    expect(second.data.waitMs, 'the wait it owes').to.be.greaterThan(10 * START_MS);
  });

  it('starts a g: component on its primary once that component is redeployed', async function () {
    this.timeout(400000);
    await oweTheWait('db', appName);
    const from = primary().getLastEventId();
    await primary().redeployComponent(appName, 'db', await ownerAuth(PRIMARY));
    const ended = await primary().waitForEvent('app:componentRedeployed', (d) => d?.identifier === DB, START_MS, { afterId: from });
    expect(ended.data.hard, 'canary: db was redeployed on its volume').to.equal(false);

    expect(await startedSince(DB, from), 'the rebuilt db was not started').to.not.equal(null);
    await holdsFor(15000, { [PRIMARY]: ['db'], [STANDBY]: [] });
  });

  it('keeps the wait of a container that vanished and is recreated', async function () {
    this.timeout(400000);
    await oweTheWait('db', appName);
    const from = primary().getLastEventId();
    const removed = await killAppContainer(primary().container, appName, 'db');
    expect(removed.exitCode, `fixture: db's container was removed (${removed.output})`).to.equal(0);

    const recreated = await waitForReconcileActuated(primary(), DB, 'recreated', 180000, { afterId: from });
    const paced = await answerSince(DB, recreated.id);
    expect(paced.data.action, 'what became of the recreated db').to.equal('backoff');
    expect(paced.data.waitMs, 'the wait the recreated db owes').to.be.greaterThan(10 * START_MS);
    expect(await getAppContainerId(primary().container, appName, 'db'), 'canary: db has a container').to.not.equal(null);
    await holdsFor(START_MS, { [PRIMARY]: [], [STANDBY]: [] });
    expect(primary().getEventBuffer().filter((e) => e.id > from && e.event === 'reconciler:actuated'
      && e.data.identifier === DB && e.data.action === 'started'), 'starts of the recreated db').to.deep.equal([]);
  });

  it('starts a g: component on its primary once an update rebuilds it', async function () {
    this.timeout(900000);
    await oweTheWait('db', appName);
    await stopTicker();
    const updated = await buildSeedableUpdate(app, (spec) => {
      spec.compose[0].environmentParameters = [...spec.compose[0].environmentParameters, 'FIXED=yes'];
    });
    const from = primary().getLastEventId();
    await deliverApp(env, updated, HOLDERS);
    const updatedHere = () => primary().getEventBuffer()
      .some((e) => e.id > from && e.event === 'app:updated' && e.data.name === appName && e.data.hash === updated.hash);
    await driveUntil(primary(), updatedHere, { blocks: UPDATE_PASS_BLOCKS, label: 'the primary applied the update' });

    expect(await startedSince(DB, from), 'the updated db was not started').to.not.equal(null);
    await holdsFor(15000, { [PRIMARY]: ['db'], [STANDBY]: [] });
  });

  it('starts nothing on the standby when the app is redeployed there', async function () {
    this.timeout(300000);
    const standby = env.clients[STANDBY];
    const before = await oneHolderAtMost();
    const from = standby.getLastEventId();
    await standby.redeployApp(appName, await ownerAuth(STANDBY));
    const ended = await standby.waitForEvent('app:softRedeployed', (d) => d?.name === appName, START_MS, { afterId: from });
    expect(ended.data.outcome, 'canary: the standby redeployed the app').to.equal('installed');
    await standby.waitForEvent('reconciler:swept', () => true, 120000, { afterId: ended.id });
    expect(before[STANDBY], 'canary: the standby ran nothing before').to.deep.equal([]);
    await holdsFor(15000, before);
  });

  it('meets the first crash of a component rebuilt on a new volume with a restart', async function () {
    this.timeout(400000);
    await oweTheWait('web', plainName);
    const from = primary().getLastEventId();
    await primary().redeployComponent(plainName, 'web', await ownerAuth(PRIMARY), { force: true });
    const ended = await primary().waitForEvent('app:componentRedeployed', (d) => d?.identifier === WEB, START_MS, { afterId: from });
    expect(ended.data.hard, 'canary: web was redeployed on a new volume').to.equal(true);

    const answer = await crash('web', plainName);
    expect(answer.data.action, 'the rebuilt web\'s first crash').to.equal('started');
  });
});
