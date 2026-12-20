/*
 * Every mount an app is given - its primary, a directory, a file, and each form of
 * reference to another component's storage - is writable by an application that
 * does not run as root, in a test install and in a real install alike, on a node
 * whose FluxOS is root and on one whose FluxOS is not.
 *
 * A test install predicts whether the real install works, so it must give the
 * app the same mounts the real one does. Most published images run as a user of
 * their own; the app here is the test-app image with its User set to 10000, which
 * is neither root nor the unprivileged node's FluxOS account (1000). WRITE_PROBE
 * and FILE_PROBE make each container write to every directory and open every
 * file it mounts as its first act, logging one line per path and exiting 73 if
 * any refuses. The claim is read from those lines: from inside the container,
 * through the bind, as the image's own user. Each path's mode is asserted in the
 * same comparison, because a failure there names the cause.
 *
 * The two components carry every containerData form between them:
 *   web  /data | m:logs:/logs | f:settings.conf:/settings.conf
 *   api  /own | 0:/shared | c:0:logs:/alogs | cf:0:settings.conf:/asettings.conf
 *
 * The test install's containers are judged the moment they start, and a probe that
 * exits in microseconds can be judged running. So the run is held before removal
 * and the probe lines are read there; the run's own verdict is asserted once each
 * line says the write succeeded.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { buildAppSpec, registerApp } from '../framework/app-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { pushTestApp } from '../framework/registry-helper.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { appOwnerKey, nodeKey } from '../framework/keys.js';
import { authenticate } from '../auth.js';
import { waitFor, waitForBootSettled } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer } from '../framework/container.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const APP_USER = '10000';
const ROOT_NODE = 1;
const UNPRIVILEGED_NODE = 2;
const BEFORE_REMOVAL = 'testrun:beforeRemoval';
// beside the harness apps folder, /mnt/appdata/flux-apps
const RUN_ROOT = '/mnt/appdata/testruns';
const APPS_FOLDER = '/mnt/appdata/flux-apps';

// Per component: its containerData, and for each path it mounts, where it sits
// under the component's storage and whether it is a directory or a file.
const COMPONENTS = [
  {
    name: 'web',
    containerData: '/data|m:logs:/logs|f:settings.conf:/settings.conf',
    paths: [
      { target: '/data', owner: 'web', subdir: 'appdata', kind: 'directory' },
      { target: '/logs', owner: 'web', subdir: 'logs', kind: 'directory' },
      { target: '/settings.conf', owner: 'web', subdir: 'settings.conf', kind: 'file' },
    ],
  },
  {
    name: 'api',
    containerData: '/own|0:/shared|c:0:logs:/alogs|cf:0:settings.conf:/asettings.conf',
    paths: [
      { target: '/own', owner: 'api', subdir: 'appdata', kind: 'directory' },
      { target: '/shared', owner: 'web', subdir: 'appdata', kind: 'directory' },
      { target: '/alogs', owner: 'web', subdir: 'logs', kind: 'directory' },
      { target: '/asettings.conf', owner: 'web', subdir: 'settings.conf', kind: 'file' },
    ],
  },
];

function compose(appName) {
  return COMPONENTS.map(({ name, containerData, paths }) => ({
    name,
    description: `${name}, writing to every mount as uid ${APP_USER}`,
    repotag: `${REGISTRY_REPO_HOST}/${appName}:v1`,
    ports: [],
    domains: [''],
    environmentParameters: [
      `WRITE_PROBE=${paths.filter((p) => p.kind === 'directory').map((p) => p.target).join(',')}`,
      `FILE_PROBE=${paths.filter((p) => p.kind === 'file').map((p) => p.target).join(',')}`,
    ],
    commands: [],
    containerPorts: [80],
    containerData,
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  }));
}

const exec = async (client, command) => {
  const { exitCode, stdout, stderr } = await execInContainer(client.container, command);
  if (exitCode !== 0) throw new Error(`${command} failed (exit ${exitCode}): ${stderr || stdout}`);
  return stdout;
};

// Each path's probe line in a container's log: 'ok', or the refusal. Null until
// every path the component mounts has a line.
async function probeResults(client, containerName, { paths }) {
  const logs = await exec(client, `docker logs ${containerName} 2>&1`);
  const results = {};
  // eslint-disable-next-line no-restricted-syntax
  for (const { target, kind } of paths) {
    const probe = kind === 'directory' ? 'write probe' : 'file probe';
    const failed = logs.split('\n').find((line) => line.startsWith(`${probe} failed: ${target} `));
    if (failed) results[target] = failed;
    else if (logs.includes(`${probe} ok: ${target} (uid ${APP_USER})`)) results[target] = 'ok';
    else return null;
  }
  return results;
}

async function waitForProbes(client, containerName, component) {
  let results = null;
  await waitFor(async () => {
    results = await probeResults(client, containerName, component);
    return results !== null;
  }, { timeout: 60000, interval: 1000, label: `${containerName} reports a write to every mount` });
  return results;
}

const allOk = ({ paths }) => Object.fromEntries(paths.map(({ target }) => [target, 'ok']));

async function modes(client, storageOf, { paths }) {
  const found = {};
  // eslint-disable-next-line no-restricted-syntax
  for (const { target, owner, subdir } of paths) {
    // eslint-disable-next-line no-await-in-loop
    found[target] = (await exec(client, `stat -c '%F %a' ${storageOf(owner)}/${subdir}`)).trim();
  }
  return found;
}

const allOpen = ({ paths }) => Object.fromEntries(paths.map(({ target, kind }) => [target, `${kind === 'file' ? 'regular empty file' : 'directory'} 777`]));

describe('every mount is writable by a non-root app', function () {
  let env;
  dumpLogsOnFailure(() => env);
  const trialName = `e2emnttest${Date.now()}`;
  const installedName = `e2emntinst${Date.now()}`;
  let messageHash;

  before(async function () {
    this.timeout(420000);
    // Registration wants a peer each way; a fleet this small holds one each way.
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      unprivilegedNodes: [UNPRIVILEGED_NODE],
      tickerAutostart: false,
      configOverrides: { fluxapps: { minOutgoing: 1, minIncoming: 1 } },
    });
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(env.clients.map((c) => waitForBootSettled(c, 240000)));
    const registrar = env.clients[ROOT_NODE];
    await waitFor(async () => {
      const [outgoing, incoming] = await Promise.all([registrar.getPeers(), registrar.getIncomingPeers()]);
      return (outgoing.data?.length ?? 0) >= 1 && (incoming.data?.length ?? 0) >= 1;
    }, { timeout: 120000, interval: 2000, label: 'the registering node has a peer each way' });

    await pushTestApp(trialName, 'v1', 'testapp', { user: APP_USER });
    await pushTestApp(installedName, 'v1', 'testapp', { user: APP_USER });

    const result = await registerApp(registrar.url, nodeKey(ROOT_NODE + 1), buildAppSpec({ name: trialName, compose: compose(trialName) }));
    expect(result.status, `fixture: the registration was refused: ${JSON.stringify(result)}`).to.equal('success');
    messageHash = result.data;
    await Promise.all([ROOT_NODE, UNPRIVILEGED_NODE].map((i) => waitFor(
      async () => (await env.clients[i].getTempMessages(messageHash)).data?.length > 0,
      { timeout: 60000, interval: 2000, label: `node ${i} holds the temporary message` },
    )));
  });

  afterTeardown(async function () {
    await Promise.all(env?.clients.map((c) => c.releaseCheckpoint(BEFORE_REMOVAL, trialName).catch(() => {})) ?? []);
    await env?.teardown();
  });

  async function testInstallOn(index) {
    const client = env.clients[index];
    const mark = client.getLastEventId();
    await client.holdCheckpoint(BEFORE_REMOVAL, trialName);
    const { zelidauth } = await authenticate(client.url, appOwnerKey());
    // wrapped, so awaiting this helper does not wait on the held run
    const testing = client.testAppInstall(messageHash, zelidauth).catch((error) => error);
    const { data: started } = await client.waitForEvent('testrun:started', (d) => d.app === trialName, 180000, { afterId: mark });
    await client.waitForEvent('checkpoint:held', (d) => d.name === BEFORE_REMOVAL && d.key === trialName, 60000, { afterId: mark });

    const storageOf = (owner) => `${RUN_ROOT}/${started.runId}/${owner}`;
    // eslint-disable-next-line no-restricted-syntax
    for (const component of COMPONENTS) {
      const containerName = started.containers.find((name) => name.endsWith(`-${component.name}`));
      // eslint-disable-next-line no-await-in-loop
      const writes = await waitForProbes(client, containerName, component);
      // eslint-disable-next-line no-await-in-loop
      const found = { writes, modes: await modes(client, storageOf, component) };
      expect(found, `${component.name}, as uid ${APP_USER}, writes to every mount, each open to any container user: ${JSON.stringify(found)}`)
        .to.deep.equal({ writes: allOk(component), modes: allOpen(component) });
    }

    await client.releaseCheckpoint(BEFORE_REMOVAL, trialName);
    const body = await testing;
    const { data: ended } = await client.waitForEvent('testrun:ended', (d) => d.runId === started.runId, 60000, { afterId: mark });
    expect(ended.allStarted, `the test install failed: ${body}`).to.equal(true);
  }

  it('lets the app write to every mount in a test install on a node whose FluxOS is root', async function () {
    this.timeout(300000);
    await testInstallOn(ROOT_NODE);
  });

  it('lets the app write to every mount in a test install on a node whose FluxOS is not root', async function () {
    this.timeout(300000);
    await testInstallOn(UNPRIVILEGED_NODE);
  });

  it('lets the app write to every mount in a real install, on both nodes', async function () {
    this.timeout(420000);
    const app = await buildSeedableApp({
      env, name: installedName, instances: 2, compose: compose(installedName),
    });
    await installOnNodes(env, app, [ROOT_NODE, UNPRIVILEGED_NODE], { timeout: 240000 });

    // eslint-disable-next-line no-restricted-syntax
    for (const index of [ROOT_NODE, UNPRIVILEGED_NODE]) {
      const client = env.clients[index];
      const storageOf = (owner) => `${APPS_FOLDER}/flux${owner}_${installedName}`;
      // eslint-disable-next-line no-restricted-syntax
      for (const component of COMPONENTS) {
        const containerName = `flux${component.name}_${installedName}`;
        // eslint-disable-next-line no-await-in-loop
        const writes = await waitForProbes(client, containerName, component);
        // eslint-disable-next-line no-await-in-loop
        const found = { writes, modes: await modes(client, storageOf, component) };
        expect(found, `node ${index}: ${component.name}, as uid ${APP_USER}, writes to every mount, each open to any container user: ${JSON.stringify(found)}`)
          .to.deep.equal({ writes: allOk(component), modes: allOpen(component) });
        // eslint-disable-next-line no-await-in-loop
        const state = (await exec(client, `docker inspect --format '{{.State.Running}} {{.State.ExitCode}}' ${containerName}`)).trim();
        expect(state, `node ${index}: ${component.name} runs, not stopped by a refused write`).to.equal('true 0');
      }
    }
  });
});
