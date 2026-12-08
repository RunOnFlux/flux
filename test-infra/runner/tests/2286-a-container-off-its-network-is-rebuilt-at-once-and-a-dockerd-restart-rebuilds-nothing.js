// weight: heavy
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { crashAppContainer, execInContainer, restartDockerd } from '../framework/container.js';
import { waitFor, assertNoEvent } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A container running on no network (no address, no published port) is
// rebuilt as soon as the node learns of it, and a dockerd restart, after which
// every container comes back on its network, rebuilds nothing.
//
// A container whose network configuration is gone starts on no network. Docker
// before 29.10 leaves a container that way when a start fails setting up its
// networking (a host port another process holds); the node's docker here keeps
// the configuration through that failure, so the case removes it as that
// failure did, disconnecting the stopped container while the reconciler's
// restart is held (reconciler:beforeStart). The reconciler reads the container
// after its own start and rebuilds it in that pass. A container disconnected
// while it runs is rebuilt on docker's disconnect event.
//
// Each rebuild must come before the node's next sweep of every component
// (`reconciler:swept`), the one other pass that reads the container: each case
// starts as an announcement is sent, and the sweep comes with the next one.
// Each case has an app of its own, whose first run is proven before it acts:
// an unproven component has a pass booked for when it will be, and the restarts
// one case makes would pace another's.

describe('a container off its network is rebuilt at once', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const SUBJECT = 1;
  const BEFORE_START = 'reconciler:beforeStart';
  const stamp = Date.now();
  const apps = {
    started: { name: `e2eoffstart${stamp}` },
    disconnected: { name: `e2eoffrun${stamp}` },
    restarted: { name: `e2eoffdockerd${stamp}` },
  };
  Object.values(apps).forEach((app) => {
    Object.assign(app, { identifier: `${app.name}_${app.name}`, containerName: `flux${app.name}_${app.name}`, network: `fluxDockerNetwork_${app.name}` });
  });

  const client = () => env.clients[SUBJECT];
  const node = () => client().container;
  const actuated = (app, action, from, timeout) => client().waitForEvent('reconciler:actuated', (d) => d?.identifier === app.identifier
    && d?.action === action, timeout, { afterId: from });
  const attachment = async (app) => {
    const { stdout } = await execInContainer(node(), `docker inspect --format '{{json .NetworkSettings.Networks}} {{json .NetworkSettings.Ports}} {{.State.Running}}' ${app.containerName}`);
    const [nets, ports, running] = stdout.trim().split(' ');
    return { nets: Object.keys(JSON.parse(nets)), ports: JSON.parse(ports), running: running === 'true' };
  };
  const onItsNetwork = async (app) => {
    const at = await attachment(app);
    return at.running && at.nets.includes(app.network)
      && Object.values(at.ports).some((bindings) => bindings?.some((b) => b.HostPort === String(app.hostPort)));
  };
  // The next announcement, which the next sweep follows by an announcement interval.
  const announcement = async () => {
    const from = client().getLastEventId();
    return client().waitForEvent('app:running', () => true, 120000, { afterId: from });
  };
  const sweptAfter = (id) => client().getEventBuffer().find((e) => e.id > id && e.event === 'reconciler:swept');

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    const from = client().getLastEventId();
    for (const app of Object.values(apps)) {
      // eslint-disable-next-line no-await-in-loop
      const built = await buildSeedableApp({ env, name: app.name, instances: 1 });
      [app.hostPort] = built.spec.compose[0].ports;
      // eslint-disable-next-line no-await-in-loop
      await installOnNodes(env, built, [SUBJECT]);
    }
    await Promise.all(Object.values(apps).map(async (app) => {
      await waitFor(() => onItsNetwork(app), { timeout: 120000, interval: 2000, label: `fixture: ${app.name} runs on its network with its port` });
      await actuated(app, 'firstRunProven', from, 180000);
    }));
  });

  afterEach(async function () {
    await client()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('rebuilds a container its start brings up off its network before the next sweep', async function () {
    this.timeout(300000);
    const app = apps.started;
    const sent = await announcement();

    await client().holdCheckpoint(BEFORE_START, app.identifier);
    await crashAppContainer(node(), app.name);
    await client().waitForEvent('checkpoint:held', (d) => d?.name === BEFORE_START && d?.key === app.identifier, 60000, { afterId: sent.id });
    await execInContainer(node(), `docker network disconnect ${app.network} ${app.containerName}`);
    expect((await attachment(app)).nets, 'canary: the stopped container has no network').to.deep.equal([]);
    await client().releaseCheckpoint(BEFORE_START, app.identifier);

    const started = await actuated(app, 'started', sent.id, 60000);
    const rebuilt = await actuated(app, 'networkDetached', started.id, 60000).catch(() => null);
    expect(rebuilt, 'the container its start brought up off its network was not rebuilt').to.not.equal(null);
    expect(sweptAfter(sent.id)?.id ?? Infinity, 'the container was rebuilt only after a sweep').to.be.above(rebuilt.id);

    await actuated(app, 'started', rebuilt.id, 120000);
    await waitFor(() => onItsNetwork(app), { timeout: 60000, interval: 2000, label: 'the rebuilt container runs on its network with its port' });
  });

  it('rebuilds a running container disconnected from its network before the next sweep', async function () {
    this.timeout(300000);
    const app = apps.disconnected;
    const sent = await announcement();

    await execInContainer(node(), `docker network disconnect ${app.network} ${app.containerName}`);
    const rebuilt = await actuated(app, 'networkDetached', sent.id, 60000).catch(() => null);
    expect(rebuilt, 'the container disconnected from its network was not rebuilt').to.not.equal(null);
    expect(sweptAfter(sent.id)?.id ?? Infinity, 'the container was rebuilt only after a sweep').to.be.above(rebuilt.id);

    await actuated(app, 'started', rebuilt.id, 120000);
    await waitFor(() => onItsNetwork(app), { timeout: 60000, interval: 2000, label: 'the rebuilt container runs on its network with its port' });
  });

  it('rebuilds nothing when dockerd restarts', async function () {
    this.timeout(300000);
    const app = apps.restarted;
    const from = client().getLastEventId();
    await restartDockerd(node());

    await actuated(app, 'started', from, 180000);
    await waitFor(() => onItsNetwork(app), {
      timeout: 60000, interval: 2000, label: 'canary: the container runs on its network with its port again after the restart',
    });
    await assertNoEvent(client(), 'reconciler:actuated', (d) => d?.identifier === app.identifier && d?.action === 'networkDetached', 20000, { afterId: from });
  });
});
