/*
 * FluxOS opens an app's port below 1024 for the install's port test when it runs as
 * root, with no file capability on node; a FluxOS that is not root cannot.
 *
 * App ports start at 1, and the install's port test listens on each of the app's
 * ports from inside the FluxOS process. Node 1 runs FluxOS as root, as ArcaneOS
 * does; node 2 runs it as its own user. Neither node's node carries a file
 * capability. Each is given an app on a port below 1024, placed on that node alone;
 * the other two nodes are the peers its port test asks.
 *
 * The node that is not root is the case a FluxOS demoted from root meets: it needs
 * CAP_NET_BIND_SERVICE from its unit, and without it the port test is refused at
 * the bind.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { waitForAppInstalled } from '../framework/wait.js';
import { bootAndPeer, seedSpawnerApp } from '../framework/reconciler-suite.js';
import { buildSeedableTestApp } from '../framework/seed-helper.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const ROOT = 1;
const NOT_ROOT = 2;
// below 1024, and on no banned list
const ROOT_PORT = 1000;
const NOT_ROOT_PORT = 1001;
const DECIDED_MS = 180000;
const INSTALLED_MS = 300000;

describe('5101 FluxOS opens an app port below 1024 as root, with no capability on node', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const stamp = Date.now();
  const rootApp = `e2elowport${stamp}`;
  const notRootApp = `e2elowportuser${stamp}`;

  const fileCapability = async (index) => (await execInContainer(
    env.clients[index].container,
    'getcap "$(readlink -f "$(command -v node)")"',
  )).stdout.trim();

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, unprivilegedNodes: [NOT_ROOT] });
    await bootAndPeer(env);

    // FluxOS has decided about node's capability on both nodes, and set none; each
    // node keeps ports below 1024 as a host does; FluxOS runs as root on one alone
    await Promise.all([ROOT, NOT_ROOT].map(async (index) => {
      const { container } = env.clients[index];
      const { data } = await env.clients[index].waitForEvent('privilegedPorts:decided', () => true, DECIDED_MS);
      expect(data.fileCapability, `node ${index}'s decision`).to.equal('skipped');
      expect(await fileCapability(index), `node's file capability on node ${index}`).to.equal('');
      expect((await execInContainer(container, 'cat /proc/sys/net/ipv4/ip_unprivileged_port_start')).stdout.trim(), `node ${index}'s first unprivileged port`)
        .to.equal('1024');
      const uid = (await execInContainer(container, 'ps -o uid= -p "$(systemctl show fluxos -p MainPID --value)"')).stdout.trim();
      expect(uid === '0', `node ${index}'s FluxOS runs as uid ${uid}`).to.equal(index === ROOT);
    }));

    await pushTestApp(rootApp, 'v1', 'testapp');
    await pushTestApp(notRootApp, 'v1', 'testapp');
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('proves its port below 1024 and installs the app, as root', async function () {
    this.timeout(INSTALLED_MS + 60000);
    const node = env.clients[ROOT];
    const mark = node.getLastEventId();

    await seedSpawnerApp(env, await buildSeedableTestApp({ name: rootApp, instances: 1, ports: [ROOT_PORT] }), [ROOT]);

    const { data } = await node.waitForEvent(
      'ports:proven',
      (d) => (d.ports ?? []).map(Number).includes(ROOT_PORT),
      INSTALLED_MS,
      { afterId: mark },
    );
    expect(data.ok).to.equal(true);
    await waitForAppInstalled(node, rootApp, INSTALLED_MS, { afterId: mark });
    expect(await isAppContainerRunning(node.container, rootApp), 'the app\'s container').to.equal(true);
  });

  it('is refused the bind on its port below 1024, as its own user', async function () {
    this.timeout(INSTALLED_MS + 60000);
    const node = env.clients[NOT_ROOT];
    const mark = node.getLastEventId();

    await seedSpawnerApp(env, await buildSeedableTestApp({ name: notRootApp, instances: 1, ports: [NOT_ROOT_PORT] }), [NOT_ROOT]);

    const { data } = await node.waitForEvent(
      'spawner:deferred',
      (d) => d.appName === notRootApp && d.reason === 'ports_not_available',
      INSTALLED_MS,
      { afterId: mark },
    );
    expect(data.portVerdict).to.equal('error');
    expect(data.portError).to.match(new RegExp(`EACCES.*:${NOT_ROOT_PORT}\\b`));
  });
});
