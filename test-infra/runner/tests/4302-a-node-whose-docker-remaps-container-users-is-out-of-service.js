/*
 * A node whose Docker remaps container users (userns-remap) is out of service: after
 * the Docker restart that takes the setting up, nothing is reconciled until FluxOS has
 * checked the Docker that came back; the check puts the node in DOS; the node gives its
 * apps up; and a Docker restart without the setting returns it to service. A node whose
 * FluxOS starts under such a Docker is out of service from its start.
 *
 * Docker reads the setting only when it starts, and its restart drops FluxOS's event
 * stream; the stream's resubscribe is where the restarted Docker is checked. Switching
 * remapping on also moves Docker to another storage root, so the app's container is
 * missing from the Docker that comes back. The resubscribe is held while an owner's
 * restart asks for a reconcile: a reconciler acting then would rebuild the container
 * under the remapping Docker. The second node takes the setting up while its FluxOS is
 * down, as a reboot after the setting is written does, and its app's container is
 * missing when FluxOS starts.
 */
import { describe, it, before, after } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushImage } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { crashFluxos, releaseFluxos, setDockerUsernsRemap } from '../framework/container.js';
import {
  waitFor, waitForUp, waitForAppRemoved, waitForBootSettled, assertNoEvent,
} from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { appOwnerKey } from '../framework/keys.js';
import { authenticate } from '../auth.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';

const SUBJECT = 2;
const STARTED_REMAPPED = 3;
const RESUBSCRIBE = 'dockerEvents:beforeResubscribe';
const remapVerdict = (d) => d.dosState >= 100 && /userns-remap/.test(d.dosMessage ?? '');

describe('a node whose Docker remaps container users is out of service', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const appName = `e2eremap${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const startApp = `e2eremapstart${Date.now()}`;
  const actuatedFor = (id) => (d) => d.identifier === id && ['recreated', 'started'].includes(d.action);
  const actuated = actuatedFor(identifier);
  let beforeRemap;

  before(async function () {
    this.timeout(300000);
    env = await createTestEnv({ hookCtx: this, nodes: 5 });
    await bootAndPeer(env);
    const place = async (name, node) => {
      await pushImage(name, 'v1');
      const app = await buildSeedableApp({
        env,
        name,
        compose: [{
          name,
          description: 'test container',
          repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
          ports: [],
          domains: [''],
          environmentParameters: [],
          commands: [],
          containerPorts: [80],
          containerData: '/tmp',
          cpu: 0.1,
          ram: 100,
          hdd: 1,
          repoauth: '',
        }],
      });
      await installOnNodes(env, app, [node]);
      await waitForUp(env.clients[node], name, `${name} runs before Docker remaps`);
    };
    await place(appName, SUBJECT);
    await place(startApp, STARTED_REMAPPED);
  });

  after(async function () {
    this.timeout(120000);
    if (env) {
      await env.clients[SUBJECT].releaseCheckpoint(RESUBSCRIBE, 'docker').catch(() => {});
      await setDockerUsernsRemap(env.clients[SUBJECT].container, false).catch(() => {});
      await setDockerUsernsRemap(env.clients[STARTED_REMAPPED].container, false).catch(() => {});
    }
    await env?.teardown();
  });

  it('reconciles nothing under a restarted Docker it has not yet checked', async function () {
    this.timeout(240000);
    const client = env.clients[SUBJECT];
    const auth = await authenticate(client.url, appOwnerKey());
    await client.holdCheckpoint(RESUBSCRIBE, 'docker');
    beforeRemap = client.getLastEventId();
    await setDockerUsernsRemap(client.container, true);
    await client.waitForEvent('checkpoint:held', (d) => d.name === RESUBSCRIBE && d.key === 'docker', 60000, { afterId: beforeRemap });

    // The canary: a pass for the component ran, deferred or acting.
    const deferredBefore = await client.getDecisionCount('reconciler:deferred', identifier, 'dockerUnchecked');
    const passRan = async () => (await client.getDecisionCount('reconciler:deferred', identifier, 'dockerUnchecked')) > deferredBefore
      || client.getEventBuffer().some((e) => e.event === 'reconciler:actuated' && e.id > beforeRemap && e.data?.identifier === identifier);
    client.getAuthed(`/apps/apprestart/${appName}`, auth.zelidauth).catch(() => {});
    await waitFor(passRan, { timeout: 60000, interval: 1000, label: "the owner's restart reached the reconciler" });
    await assertNoEvent(client, 'reconciler:actuated', actuated, 20000, { afterId: beforeRemap });
  });

  it('takes the node out of service once it checks the restarted Docker', async function () {
    this.timeout(180000);
    const client = env.clients[SUBJECT];
    await client.releaseCheckpoint(RESUBSCRIBE, 'docker');
    await client.waitForEvent('dos:changed', remapVerdict, 120000, { afterId: beforeRemap });
  });

  it('gives its apps up, and rebuilds and starts nothing under that Docker', async function () {
    this.timeout(240000);
    const client = env.clients[SUBJECT];
    await waitForAppRemoved(client, appName, 180000, { afterId: beforeRemap });
    await assertNoEvent(client, 'reconciler:actuated', actuated, 1000, { afterId: beforeRemap });
  });

  it('returns to service once Docker restarts without remapping', async function () {
    this.timeout(180000);
    const client = env.clients[SUBJECT];
    const held = await client.getDOSState();
    expect(held.data?.dosMessage ?? '', 'the node is out of service for remapping before Docker restarts without it').to.match(/userns-remap/);
    const beforeRestore = client.getLastEventId();
    await setDockerUsernsRemap(client.container, false);
    await client.waitForEvent('dos:changed', (d) => d.dosState < 100 && !/userns-remap/.test(d.dosMessage ?? ''), 120000, { afterId: beforeRestore });
  });

  it('is out of service from its start when FluxOS starts under a remapping Docker, and rebuilds nothing', async function () {
    this.timeout(300000);
    const client = env.clients[STARTED_REMAPPED];
    const startIdentifier = `${startApp}_${startApp}`;
    const beforeStart = client.getLastEventId();
    await crashFluxos(client.container, { hold: true });
    await setDockerUsernsRemap(client.container, true);
    await releaseFluxos(client.container);

    await client.waitForEvent('dos:changed', remapVerdict, 120000, { afterId: beforeStart });
    const settled = await waitForBootSettled(client, 120000, { afterId: beforeStart });
    expect(settled.data?.decision, 'boot starts none of the apps').to.equal('outOfService');
    await waitForAppRemoved(client, startApp, 180000, { afterId: beforeStart });
    await assertNoEvent(client, 'reconciler:actuated', actuatedFor(startIdentifier), 1000, { afterId: beforeStart });
  });
});
