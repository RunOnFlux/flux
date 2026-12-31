// weight: medium
/*
 * A container that could not be connected to a linked app's network runs without it and
 * is connected to it later, with nothing else to bring the node back to it.
 *
 * `web` is linked to `linked`. Docker is held still (its unit frozen) as FluxOS goes to
 * connect web to linked's network, so the connection fails as it does on a node whose
 * docker does not answer: once while web runs, and once in a start of web, which goes on
 * without that network. It is tried again within a minute. A network docker does not have
 * is looked for every five minutes: `linked` is stopped by its owner and its network
 * pruned, and made again at once. A network FluxOS makes again is not waited for: `linked`
 * is stopped, its network pruned, and the start FluxOS then makes of it makes the network
 * and connects web to it.
 *
 * A linked app that an operation holds is left out of a start: web, stopped, is started
 * while a hard redeploy of `linked`, which has made its network again, is still sending
 * its announcement. It starts on its own network alone, and is connected to the new one
 * as the redeploy lets `linked` go.
 *
 * The other pass that would find a missing network is the sweep of every component
 * (`reconciler:swept`), which comes with an announcement and when docker's event stream
 * is opened again. The fleet runs on production's location timings, which put
 * announcements about an hour apart, and each case ends by reading that none came.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  answerByName, appContainer, appNetwork, containerState, disconnectFrom, listenerComponent, networkId, pushListener, removeNetwork,
} from '../framework/app-networks.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer } from '../framework/container.js';
import { DOCKERD_UNIT, freezeUnit, thawUnit } from '../framework/systemd-control.js';
import {
  assertNoEvent, waitFor, waitForNetworkConnected, waitForReconcileActuated,
} from '../framework/wait.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

describe('a failed connection to a linked app\'s network', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const SUBJECT = 1;
  const BEFORE_START = 'reconciler:beforeStart';
  const BEFORE_CONNECT = 'container:beforeNetworkConnect';
  const ANNOUNCING = 'apps:beforeAnnouncementSent';
  // past the retry of a network docker has, and well short of one it does not have
  const FIRST_RETRY_MS = 60000;
  const stamp = Date.now();
  const app = `e2elinkretry${stamp}`;
  const linked = `e2elinkpeer${stamp}`;
  const WEB = appContainer(app, 'web');
  const API = appContainer(linked, 'api');
  const OWN = appNetwork(app);
  const LINKED = appNetwork(linked);

  const client = () => env.clients[SUBJECT];
  const node = () => client().container;
  const mark = () => client().getLastEventId();
  const actuated = (component, action, from, timeout = 60000) => waitForReconcileActuated(client(), component, action, timeout, { afterId: from });
  const isHeld = (name, key, from) => client().waitForEvent('checkpoint:held', (d) => d?.name === name && d?.key === key, 60000, { afterId: from });
  const connectFailed = (from) => client().waitForEvent('container:networkConnectFailed', (d) => d?.container === WEB && d?.network === LINKED, 120000, { afterId: from });
  const noSweepSince = (from) => {
    expect(client().getEventBuffer().filter((e) => e.id > from && e.event === 'reconciler:swept').map((e) => e.data), 'canary: a sweep would have found it').to.deep.equal([]);
  };
  const isWhole = () => waitFor(async () => await answerByName(node(), WEB, API) === `api_${linked}` && await answerByName(node(), API, WEB) === `web_${app}`, {
    timeout: 60000, interval: 1000, label: 'web and the linked app reach each other',
  });
  // Docker answers nothing from the moment FluxOS goes to connect web to the linked
  // app's network until that has failed.
  const failTheConnection = async (from) => {
    await isHeld(BEFORE_CONNECT, WEB, from);
    await freezeUnit(node(), DOCKERD_UNIT);
    try {
      await client().releaseCheckpoint(BEFORE_CONNECT, WEB);
      return await connectFailed(from);
    } finally {
      await thawUnit(node(), DOCKERD_UNIT);
    }
  };

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { ...PRODUCTION_LOCATION_EXPIRIES, dockerProbeTimeoutMs: 5000 } },
    });
    await bootAndPeer(env);
    const image = await pushListener('e2enetlistener');
    const from = mark();
    await installOnNodes(env, await buildSeedableApp({
      env, name: linked, instances: 1, compose: [listenerComponent('api', image)],
    }), [SUBJECT]);
    await installOnNodes(env, await buildSeedableApp({
      env, name: app, instances: 1, compose: [listenerComponent('web', image)], description: `networkWith:[${linked}]`,
    }), [SUBJECT]);
    // an unproven component has a pass booked for when it will be
    await Promise.all([`api_${linked}`, `web_${app}`].map((component) => actuated(component, 'firstRunProven', from, 300000)));
    await isWhole();
  });

  afterEach(async function () {
    this.timeout(60000);
    await client()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('is made while the container runs', async function () {
    this.timeout(300000);
    const was = await containerState(node(), WEB);
    const from = mark();
    await client().holdCheckpoint(BEFORE_CONNECT, WEB);
    await disconnectFrom(node(), LINKED, WEB);
    const failed = await failTheConnection(from);
    expect(Object.keys((await containerState(node(), WEB)).networks), 'canary: it is off the linked network').to.deep.equal([OWN]);

    await waitForNetworkConnected(client(), WEB, LINKED, FIRST_RETRY_MS, { afterId: failed.id });
    noSweepSince(from);
    await isWhole();
    const now = await containerState(node(), WEB);
    expect({ id: now.id, startedAt: now.startedAt }, 'the same run of the same container').to.deep.equal({ id: was.id, startedAt: was.startedAt });
  });

  it('is made after a start that went on without it', async function () {
    this.timeout(300000);
    const from = mark();
    await client().holdCheckpoint(BEFORE_START, `web_${app}`);
    const stopped = await execInContainer(node(), `docker stop -t 1 ${WEB}`);
    expect(stopped.exitCode, `fixture: web was stopped (${stopped.output})`).to.equal(0);
    await isHeld(BEFORE_START, `web_${app}`, from);
    await disconnectFrom(node(), LINKED, WEB);
    await client().holdCheckpoint(BEFORE_CONNECT, WEB);
    await client().releaseCheckpoint(BEFORE_START, `web_${app}`);
    const failed = await failTheConnection(from);

    const started = await actuated(`web_${app}`, 'started', failed.id);
    const connected = await waitForNetworkConnected(client(), WEB, LINKED, FIRST_RETRY_MS, { afterId: failed.id });
    expect(connected.id, 'canary: it started without the linked network').to.be.above(started.id);
    noSweepSince(from);
    await isWhole();
  });

  it('waits longer for a network docker does not have', async function () {
    this.timeout(600000);
    const auth = (await authenticate(client().url, appOwnerKey())).zelidauth;
    const from = mark();
    expect((await client().appControl('appstop', linked, auth)).status).to.equal(200);
    await actuated(`api_${linked}`, 'stopped', from);
    await client().holdCheckpoint(BEFORE_CONNECT, WEB);
    await disconnectFrom(node(), LINKED, WEB);
    await isHeld(BEFORE_CONNECT, WEB, from);
    const restore = await removeNetwork(node(), LINKED);
    await client().releaseCheckpoint(BEFORE_CONNECT, WEB);
    const failed = await connectFailed(from);
    await assertNoEvent(client(), 'container:networkConnectFailed', (d) => d?.container === WEB, FIRST_RETRY_MS, { afterId: failed.id });
    await restore();

    await waitForNetworkConnected(client(), WEB, LINKED, 300000, { afterId: failed.id });
    noSweepSince(from);
    const starting = mark();
    expect((await client().appControl('appstart', linked, auth)).status).to.equal(200);
    await actuated(`api_${linked}`, 'started', starting);
    await isWhole();
  });

  it('is made as the linked app is started on a network that had to be made again', async function () {
    this.timeout(400000);
    const from = mark();
    await client().holdCheckpoint(BEFORE_START, `api_${linked}`);
    const stopped = await execInContainer(node(), `docker stop -t 1 ${API}`);
    expect(stopped.exitCode, `fixture: the linked app's container was stopped (${stopped.output})`).to.equal(0);
    await isHeld(BEFORE_START, `api_${linked}`, from);
    await client().holdCheckpoint(BEFORE_CONNECT, WEB);
    await disconnectFrom(node(), LINKED, WEB);
    await isHeld(BEFORE_CONNECT, WEB, from);
    await removeNetwork(node(), LINKED);
    await client().releaseCheckpoint(BEFORE_CONNECT, WEB);
    const failed = await connectFailed(from);

    await client().releaseCheckpoint(BEFORE_START, `api_${linked}`);
    const made = await actuated(`api_${linked}`, 'networkPruned', failed.id);
    await waitForNetworkConnected(client(), WEB, LINKED, FIRST_RETRY_MS, { afterId: made.id });
    noSweepSince(from);
    await isWhole();
  });

  it('is made once a redeploy that held the linked app through its start lets it go', async function () {
    this.timeout(600000);
    const auth = (await authenticate(client().url, appOwnerKey())).zelidauth;
    const from = mark();
    expect((await client().appControl('appstop', app, auth)).status).to.equal(200);
    await actuated(`web_${app}`, 'stopped', from);
    const was = await networkId(node(), LINKED);

    // the redeploy holds the app until its announcement is sent
    await client().holdCheckpoint(ANNOUNCING);
    const redeployed = { answer: client().redeployApp(linked, auth, { force: true }) };
    redeployed.answer.catch(() => {});
    await client().waitForEvent('checkpoint:held', (d) => d?.name === ANNOUNCING, 300000, { afterId: from });
    const made = await networkId(node(), LINKED);
    expect(made !== null && made !== was, 'canary: the linked app has a new network').to.equal(true);

    const starting = mark();
    expect((await client().appControl('appstart', app, auth)).status).to.equal(200);
    await actuated(`web_${app}`, 'started', starting);
    expect(Object.keys((await containerState(node(), WEB)).networks), 'canary: it started without the linked network').to.deep.equal([OWN]);

    const releasing = mark();
    await client().releaseCheckpoint(ANNOUNCING);
    await redeployed.answer;
    await client().waitForEvent('app:operationEnded', (d) => d?.appName === linked && d?.operation === 'redeploy', 120000, { afterId: releasing });
    await waitForNetworkConnected(client(), WEB, LINKED, FIRST_RETRY_MS, { afterId: releasing });
    noSweepSince(releasing);
    await isWhole();
  });
});
