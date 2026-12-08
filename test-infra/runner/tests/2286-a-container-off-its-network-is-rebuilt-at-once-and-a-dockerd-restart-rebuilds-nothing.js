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
// A start that fails setting up a container's networking strips the container
// of its network, and the next start of it succeeds off its network. The
// reconciler reads that from the inspect after its own start and rebuilds the
// container in that pass: the app's container is killed and the reconciler's
// restart held (reconciler:beforeStart) while another process on the node holds
// the app's published host port, so the start fails on the port, and with the
// port free the retry starts the container off its network. A container
// disconnected from its network while it runs is rebuilt on docker's disconnect
// event.
//
// Each rebuild must come before the node's next sweep of every component
// (`reconciler:swept`), the one other pass that reads the container: each case
// starts as an announcement is sent, and the sweep comes with the next one.

describe('a container off its network is rebuilt at once', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2eoffnet${Date.now()}`;
  const identifier = `${appName}_${appName}`;
  const containerName = `flux${identifier}`;
  const SUBJECT = 1;
  const BEFORE_START = 'reconciler:beforeStart';
  let hostPort;

  const client = () => env.clients[SUBJECT];
  const node = () => client().container;
  const actuated = (action, from, timeout) => client().waitForEvent('reconciler:actuated', (d) => d?.identifier === identifier
    && d?.action === action, timeout, { afterId: from });
  const networks = async () => {
    const { stdout } = await execInContainer(node(), `docker inspect --format '{{json .NetworkSettings.Networks}} {{json .NetworkSettings.Ports}} {{.State.Running}}' ${containerName}`);
    const [nets, ports, running] = stdout.trim().split(' ');
    return { nets: JSON.parse(nets), ports: JSON.parse(ports), running: running === 'true' };
  };

  before(async function () {
    this.timeout(420000);
    env = await createTestEnv({ hookCtx: this, nodes: 3 });
    await bootAndPeer(env);
    const app = await buildSeedableApp({ env, name: appName, instances: 1 });
    [hostPort] = app.spec.compose[0].ports;
    const installed = client().getLastEventId();
    await installOnNodes(env, app, [SUBJECT]);
    await waitFor(async () => (await networks()).running, { timeout: 120000, interval: 2000, label: 'the app runs on the subject' });
    // A component whose first run is not yet proven has a pass booked for when it
    // will be; the one this app has run here for long enough has none.
    await client().waitForEvent('reconciler:actuated', (d) => d?.identifier === identifier && d?.action === 'firstRunProven', 180000, { afterId: installed });
    const at = await networks();
    expect(Object.keys(at.nets), 'fixture: the container runs on its own network').to.deep.equal([`fluxDockerNetwork_${appName}`]);
  });

  afterEach(async function () {
    await client()?.releaseAllCheckpoints().catch(() => {});
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('rebuilds the container before the next sweep, on its network with its port', async function () {
    this.timeout(300000);
    const announced = client().getLastEventId();
    const sent = await client().waitForEvent('app:running', () => true, 120000, { afterId: announced });

    await client().holdCheckpoint(BEFORE_START, identifier);
    await crashAppContainer(node(), appName);
    await client().waitForEvent('checkpoint:held', (d) => d?.name === BEFORE_START && d?.key === identifier, 60000, { afterId: sent.id });
    const { stdout: holder } = await execInContainer(node(),
      `nohup node -e "require('net').createServer().listen(${hostPort}, '0.0.0.0')" >/dev/null 2>&1 & echo $!`);
    const holderPid = holder.trim();
    const portHex = hostPort.toString(16).toUpperCase().padStart(4, '0');
    await waitFor(async () => (await execInContainer(node(), `grep -c ':${portHex} 00000000:0000 0A' /proc/net/tcp`)).stdout.trim() === '1', {
      timeout: 15000, interval: 300, label: 'another process holds the app\'s host port',
    });
    await client().releaseCheckpoint(BEFORE_START, identifier);

    const failed = await actuated('startFailed', sent.id, 30000);
    expect(failed.data.reason, 'canary: the start failed setting up the container\'s networking').to.match(/networking|address already in use/);
    await execInContainer(node(), `kill ${holderPid}`);

    const started = await actuated('started', failed.id, 60000);
    const rebuilt = await actuated('networkDetached', started.id, 60000).catch(() => null);
    const swept = client().getEventBuffer().find((e) => e.id > sent.id && e.event === 'reconciler:swept');
    expect(rebuilt, 'the container that started off its network was not rebuilt').to.not.equal(null);
    expect(swept?.id ?? Infinity, 'the container was rebuilt only after a sweep').to.be.above(rebuilt.id);

    await actuated('started', rebuilt.id, 60000);
    await waitFor(async () => {
      const at = await networks();
      return at.running && Object.keys(at.nets).includes(`fluxDockerNetwork_${appName}`)
        && Object.values(at.ports).some((bindings) => bindings?.some((b) => b.HostPort === String(hostPort)));
    }, { timeout: 60000, interval: 2000, label: 'the rebuilt container runs on its network with its port published' });
  });

  it('rebuilds a running container disconnected from its network before the next sweep', async function () {
    this.timeout(300000);
    const announced = client().getLastEventId();
    const sent = await client().waitForEvent('app:running', () => true, 120000, { afterId: announced });

    await execInContainer(node(), `docker network disconnect fluxDockerNetwork_${appName} ${containerName}`);
    expect(Object.keys((await networks()).nets), 'canary: the running container is off its network').to.deep.equal([]);

    const rebuilt = await actuated('networkDetached', sent.id, 60000).catch(() => null);
    const swept = client().getEventBuffer().find((e) => e.id > sent.id && e.event === 'reconciler:swept');
    expect(rebuilt, 'the container disconnected from its network was not rebuilt').to.not.equal(null);
    expect(swept?.id ?? Infinity, 'the container was rebuilt only after a sweep').to.be.above(rebuilt.id);

    await actuated('started', rebuilt.id, 60000);
    await waitFor(async () => {
      const at = await networks();
      return at.running && Object.keys(at.nets).includes(`fluxDockerNetwork_${appName}`);
    }, { timeout: 60000, interval: 2000, label: 'the rebuilt container runs on its network' });
  });

  it('rebuilds nothing when dockerd restarts', async function () {
    this.timeout(300000);
    const from = client().getLastEventId();
    await restartDockerd(node());

    const started = await actuated('started', from, 120000);
    await waitFor(async () => {
      const at = await networks();
      return at.running && Object.keys(at.nets).includes(`fluxDockerNetwork_${appName}`);
    }, { timeout: 60000, interval: 2000, label: 'canary: the container is running on its network again after the restart' });
    await assertNoEvent(client(), 'reconciler:actuated', (d) => d?.identifier === identifier && d?.action === 'networkDetached', 20000, { afterId: from });
    expect(started.data.identifier).to.equal(identifier);
  });
});
