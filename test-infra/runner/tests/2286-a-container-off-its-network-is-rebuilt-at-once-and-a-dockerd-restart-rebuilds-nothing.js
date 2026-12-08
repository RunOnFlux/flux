// weight: heavy
// docker: each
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
// 29.0 to 29.9 leaves a container that way when a start fails setting up its
// networking (a host port another process holds); the first case removes it as
// that failure does, whatever the docker, disconnecting the stopped container while the reconciler's
// restart is held (reconciler:beforeStart). The reconciler reads the container
// after its own start and rebuilds it in that pass. A container disconnected
// while it runs is rebuilt on docker's disconnect event.
//
// A start after one that failed on a held host port is the field's way into
// that state, on docker 29.0 to 29.9; on any other docker the container keeps
// its network through the failure and nothing is rebuilt. The suite runs on
// every docker in test-infra/docker-versions.
//
// Each rebuild must come before any sweep of every component
// (`reconciler:swept`), the one other pass that reads the container, after the
// start or disconnect that left it off its network: each disconnect case starts
// as an announcement is sent, and the sweep comes with the next one.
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
    held: { name: `e2eoffport${stamp}` },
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
  // Docker 29.0 to 29.9 drops a container's network configuration when a start
  // fails setting up its networking.
  const dockerStripsOnFailedStart = async () => {
    const { stdout } = await execInContainer(node(), "docker version --format '{{.Server.Version}}'");
    const [major, minor] = stdout.trim().split('.').map(Number);
    return major === 29 && minor < 10;
  };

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
    expect(sweptAfter(started.id)?.id ?? Infinity, 'the container was rebuilt only after a sweep').to.be.above(rebuilt.id);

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

  it('rebuilds a container whose start after a held host port comes up off its network, and only that', async function () {
    this.timeout(300000);
    const app = apps.held;
    const strips = await dockerStripsOnFailedStart();
    const sent = await announcement();

    await client().holdCheckpoint(BEFORE_START, app.identifier);
    await crashAppContainer(node(), app.name);
    await client().waitForEvent('checkpoint:held', (d) => d?.name === BEFORE_START && d?.key === app.identifier, 60000, { afterId: sent.id });
    const { stdout: holder } = await execInContainer(node(),
      `nohup node -e "require('net').createServer().listen(${app.hostPort}, '0.0.0.0')" >/dev/null 2>&1 & echo $!`);
    const portHex = app.hostPort.toString(16).toUpperCase().padStart(4, '0');
    await waitFor(async () => (await execInContainer(node(), `grep -c ':${portHex} 00000000:0000 0A' /proc/net/tcp`)).stdout.trim() === '1', {
      timeout: 15000, interval: 300, label: 'another process holds the app\'s host port',
    });
    await client().releaseCheckpoint(BEFORE_START, app.identifier);

    const failed = await actuated(app, 'startFailed', sent.id, 30000);
    expect(failed.data.reason, 'canary: the start failed setting up the container\'s networking').to.match(/networking/);
    expect((await attachment(app)).nets, `the failed start ${strips ? 'kept' : 'dropped'} the container's network`)
      .to.deep.equal(strips ? [] : [app.network]);
    await execInContainer(node(), `kill ${holder.trim()}`);

    const started = await actuated(app, 'started', failed.id, 120000);
    if (strips) {
      const rebuilt = await actuated(app, 'networkDetached', started.id, 60000).catch(() => null);
      expect(rebuilt, 'the container its start brought up off its network was not rebuilt').to.not.equal(null);
      expect(sweptAfter(started.id)?.id ?? Infinity, 'the container was rebuilt only after a sweep').to.be.above(rebuilt.id);
      await actuated(app, 'started', rebuilt.id, 120000);
    } else {
      await assertNoEvent(client(), 'reconciler:actuated', (d) => d?.identifier === app.identifier && d?.action === 'networkDetached', 20000, { afterId: started.id });
    }
    await waitFor(() => onItsNetwork(app), { timeout: 60000, interval: 2000, label: 'the container runs on its network with its port' });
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
