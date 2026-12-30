// upgrades-from: release
// weight: heavy
/*
 * A container the release runs in a loop because it is on no network starts on its
 * network once its node runs this tree, and stays up.
 *
 * On the docker the release's nodes run, a start that fails on a host port another
 * process holds takes the container off its network. Its app exits at once without one,
 * sooner than the release looks for a container off its network, so the release starts it
 * again and again as it is. The state is the release's own, made by that failure on it.
 *
 * Node 2 runs this tree throughout: the image the subject is upgraded to.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import {
  answerOnPort, appContainer, appNetwork, containerState, listenerComponent, pushListener,
} from '../framework/app-networks.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer, holdHostPort } from '../framework/container.js';
import { assertNoEvent, waitFor, waitForReconcileActuated } from '../framework/wait.js';
import { PRODUCTION_LOCATION_EXPIRIES } from '../framework/coupled-knobs.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));
const SUBJECT = 1;
const THIS_TREE = 2;
const BEFORE_START = 'reconciler:beforeStart';

describe('a container the release left off its network', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2enetup${Date.now()}`;
  const identifier = `gate_${appName}`;
  const container = appContainer(appName, 'gate');
  let port;
  let id;

  const client = () => env.clients[SUBJECT];
  const actuated = (action, from, timeout) => waitForReconcileActuated(client(), identifier, action, timeout, { afterId: from });

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      nodeImageTags: { [SUBJECT]: BASE_TAG },
      configOverrides: {
        // The app must outlive the node's silence while it is upgraded, and its loop
        // must not wait minutes between starts.
        fluxapps: { ...PRODUCTION_LOCATION_EXPIRIES, crashBackoffDelaysMs: [0, 5000] },
      },
    });
    await bootAndPeer(env);
    const image = await pushListener('e2enetlistener');
    const app = await buildSeedableApp({
      env, name: appName, instances: 1, compose: [listenerComponent('gate', image, { needsNetwork: true })],
    });
    [port] = app.spec.compose[0].ports;
    const installed = client().getLastEventId();
    await installOnNodes(env, app, [SUBJECT]);
    await actuated('firstRunProven', installed, 180000);
    ({ id } = await containerState(client().container, container));

    const from = client().getLastEventId();
    await client().holdCheckpoint(BEFORE_START, identifier);
    await execInContainer(client().container, `docker stop -t 1 ${container}`);
    await client().waitForEvent('checkpoint:held', (d) => d?.name === BEFORE_START && d?.key === identifier, 60000, { afterId: from });
    const free = await holdHostPort(client().container, port);
    await client().releaseCheckpoint(BEFORE_START, identifier);
    const failed = await actuated('startFailed', from, 60000);
    await free();
    const first = await actuated('started', failed.id, 120000);
    await actuated('started', first.id, 180000);
    expect((await containerState(client().container, container)).networks, 'fixture: the release starts it on no network').to.deep.equal({});
    expect(await answerOnPort(client().container, port), 'fixture: nobody answers on its port').to.equal('');
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('starts on its network, and stays up', async function () {
    this.timeout(600000);
    await env.upgradeNode(SUBJECT, { tag: env.nodeImageTag(THIS_TREE) });
    await waitFor(async () => await answerOnPort(client().container, port) === `gate_${appName}`, {
      timeout: 420000, interval: 3000, label: 'the app answers on its port on the upgraded node',
    });
    const up = await containerState(client().container, container);
    expect({ id: up.id, networks: Object.keys(up.networks) }).to.deep.equal({ id, networks: [appNetwork(appName)] });
    await assertNoEvent(client(), 'reconciler:actuated', (d) => d?.identifier === identifier && ['started', 'backoff'].includes(d?.action), 15000);
    expect((await containerState(client().container, container)).startedAt, 'it has not restarted').to.equal(up.startedAt);
  });
});
