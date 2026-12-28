/*
 * A container gets the entries of its app volume as the node made them: docker
 * puts nothing of the image into one, and a file mount stands over a file the
 * image ships.
 *
 * The image is one as apps on the network have them: it ships a file in a
 * root-owned directory at each path a volume entry is mounted on, and its
 * container runs as an account that is not root. A volume entry mounted as a
 * docker volume is filled from the image's path at the target when it is empty,
 * and takes that path's owner and mode, unless the mount says otherwise: the
 * app's folder would hold the image's files and be closed to the app.
 *
 *   one    appdata at /srv/app and a folder mount at /srv/mods, each over a
 *          directory the image ships with a file in it
 *   two    a file mount at /etc/settings.conf, over a file the image ships
 *
 * Neither app is replicated: what the container is given is decided where its
 * mounts are asked for, the same for every kind of volume.
 *
 * Docker 29.3.1, which most of the network runs, also refuses to create the
 * second container without that word on the mount; later releases create it.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer, isAppContainerRunning } from '../framework/container.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { volumeRoot } from '../framework/volume-fixture.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const HOLDER = 1;
const APP_USER = '1000:1000';
const SHIPPED = 'shipped-with-the-image';
const SETTINGS = 'settings.conf';

describe('docker puts nothing of the image into an app volume', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const one = `e2enocopyone${ts}`;
  const two = `e2enocopytwo${ts}`;
  const containerOf = (name) => `flux${name}_${name}`;

  const run = (command) => execInContainer(env.clients[HOLDER].container, `sh -c '${command}'`);
  const sh = async (command) => {
    const result = await run(command);
    expect(result.exitCode, `${command}: ${result.output}`).to.equal(0);
    return result.stdout.trim();
  };
  const inApp = (name, command) => run(`docker exec ${containerOf(name)} /bin/busybox ${command}`);
  const component = (name, containerData) => ({
    name,
    description: 'an image with content where its volume is mounted',
    repotag: `${REGISTRY_REPO_HOST}/${name}:v1`,
    ports: [],
    domains: [''],
    environmentParameters: [],
    commands: [],
    containerPorts: [80],
    containerData,
    cpu: 0.1,
    ram: 100,
    hdd: 1,
    repoauth: '',
  });
  const install = async (name, containerData) => {
    await installOnNodes(env, await buildSeedableApp({ name, instances: 1, compose: [component(name, containerData)] }), [HOLDER]);
  };
  const runs = (name) => waitFor(() => isAppContainerRunning(env.clients[HOLDER].container, name), {
    timeout: 240000, interval: 2000, label: `the container of ${name} runs`,
  });

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      configOverrides: { fluxapps: { volumeOperations: { image: executorImageReference() } } },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env);

    await pushBusybox(one, 'v1', 'one', {
      user: APP_USER,
      files: { 'srv/app/default.conf': SHIPPED, 'srv/mods/shipped.mod': SHIPPED, 'opt/kept/readme': SHIPPED },
    });
    await pushBusybox(two, 'v1', 'two', { user: APP_USER, files: { [`etc/${SETTINGS}`]: SHIPPED } });
    await install(one, '/srv/app|m:mods:/srv/mods');
    await runs(one);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('runs the app as the account its image names, on an image that ships files', async function () {
    this.timeout(60000);
    const account = [await inApp(one, 'id -u'), await inApp(one, 'id -g')].map((id) => id.stdout.trim()).join(':');
    expect(account, 'fixture: the account the container runs as').to.equal(APP_USER);
    const kept = await inApp(one, 'cat /opt/kept/readme');
    expect(kept.stdout.trim(), `fixture: a file the image ships outside every mount: ${kept.output}`).to.equal(SHIPPED);
  });

  ['appdata', 'mods'].forEach((entry) => {
    it(`leaves the empty ${entry} folder as the node made it: open to any account, and holding none of the image's files`, async function () {
      this.timeout(60000);
      expect(await sh(`stat -c "%a %F" ${volumeRoot(one)}/${entry}`), `the mode of ${entry}`).to.equal('777 directory');
      expect(await sh(`ls -A ${volumeRoot(one)}/${entry}`), `what ${entry} holds`).to.equal('');
    });
  });

  it('takes what the app writes to its folders as the account it runs as', async function () {
    this.timeout(60000);
    const written = await inApp(one, 'sh -c "echo mine > /srv/app/own.txt && echo mine > /srv/mods/own.mod"');
    expect(written.exitCode, `the app writing its data: ${written.output}`).to.equal(0);
    expect(await sh(`stat -c "%u:%g" ${volumeRoot(one)}/appdata/own.txt`), 'the owner of what the app wrote').to.equal(APP_USER);
    expect(await sh(`cat ${volumeRoot(one)}/mods/own.mod`)).to.equal('mine');
  });

  it('starts a container whose file mount stands over a file its image ships, on the node\'s file', async function () {
    this.timeout(420000);
    await install(two, `/srv/app|f:${SETTINGS}:/etc/${SETTINGS}`);
    await runs(two);

    const seen = await inApp(two, `cat /etc/${SETTINGS}`);
    expect(seen.exitCode, `the app reading its file mount: ${seen.output}`).to.equal(0);
    expect(seen.stdout, 'what the app reads at its file mount').to.equal('');
    const written = await inApp(two, `sh -c "echo set-by-the-app > /etc/${SETTINGS}"`);
    expect(written.exitCode, `the app writing its file mount: ${written.output}`).to.equal(0);
    expect(await sh(`cat ${volumeRoot(two)}/file-mounts/${SETTINGS}`), 'the file in the file-mounts folder').to.equal('set-by-the-app');
  });
});
