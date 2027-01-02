import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer } from '../framework/container.js';
import { pushImage } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import {
  waitFor, waitForReconcileActuated, waitForAppRemoved,
} from '../framework/wait.js';
import { hideFolderVolume, showFolderVolume } from '../framework/volume-fixture.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

// A volume image is a file named after the app, and a filename is not proof of
// anything: any process that can write where FluxOS looks can leave one. What
// makes an image this node's is that this node made it - it chose the path and
// stamped the filesystem with a UUID of its own, and it keeps both.
//
// The unit suite can only show the flag was passed and the pair was stored.
// These run it against a real mke2fs, a real loop mount and the reconciler
// that is running on every node:
//  - the filesystem carries the stamp, on the image actually written to disk
//  - the genuine image mounts again after its volume was away, so the refusal
//    below is a refusal and not a node that mounts nothing
//  - a foreign filesystem left at that exact path is REFUSED, not mounted as
//    root over the app's directory, and the app is given up: its own volume is
//    not on this node

const appId = (name) => `flux${name}_${name}`;
const appDir = (name) => `/mnt/appdata/flux-apps/${appId(name)}`;
const volFile = (name) => `/mnt/appdata/${appId(name)}FLUXFSVOL`;
// Beside the image, so moving it there is a rename and not a copy, and its
// name matches no FLUXFSVOL pattern so nothing searches it up.
const ASIDE = '/mnt/appdata/genuine-under-test.img';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function isMountpoint(container, dir) {
  const r = await execInContainer(container, `mountpoint -q ${dir}`);
  return r.exitCode === 0;
}

// Cache disabled: blkid keys on the path, so a file replaced at a path it has
// already probed is answered with the previous file's UUID - which is exactly
// what this suite substitutes, reported as though nothing had changed.
async function fsUuidOf(container, file) {
  const r = await execInContainer(container, `blkid -c /dev/null -o value -s UUID ${file}`);
  return r.stdout.trim();
}

describe('an app volume is the image this node made, not the one under its name', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const ts = Date.now();
  const name = `e2evolstamp${ts}`;
  const MARKER = 'ours.txt';
  const identifier = `${name}_${name}`;

  let container;
  let stamp;

  before(async function () {
    this.timeout(480000);
    env = await createTestEnv({ hookCtx: this, nodes: 3, tickerAutostart: false });
    await bootAndPeer(env);

    await pushImage(name, 'v1');
    const app = await buildSeedableApp({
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
        containerData: '/appdata',
        cpu: 0.1,
        ram: 100,
        hdd: 1,
        repoauth: '',
      }],
    });
    await installOnNodes(env, app, [0]);
    container = env.clients[0].container;

    // a file inside the app's own volume, so a swapped image is visible as the
    // absence of data rather than having to be inferred
    const wrote = await execInContainer(container, `sh -c 'echo ours > ${appDir(name)}/appdata/${MARKER}'`);
    expect(wrote.exitCode, `the marker was not written: ${wrote.output}`).to.equal(0);
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('stamps the filesystem it creates, on the image that is actually on disk', async function () {
    this.timeout(60000);

    const r = await execInContainer(container, `test -f ${volFile(name)}`);
    expect(r.exitCode, 'the volume image is not where the install put it').to.equal(0);

    stamp = await fsUuidOf(container, volFile(name));
    // mke2fs without -U generates one too, so the assertion that matters is
    // that it is there to be compared against later, on a real filesystem
    expect(stamp, 'the image carries no filesystem UUID').to.match(UUID);
    expect(await isMountpoint(container, appDir(name)), 'the app directory is not a mountpoint').to.equal(true);
  });

  it('mounts the genuine image, so the refusal below is a refusal', async function () {
    this.timeout(300000);

    // the canary: without this, a node that mounts nothing at all would pass
    // the test below
    const afterId = env.clients[0].getLastEventId();
    await hideFolderVolume(container, appId(name));
    await waitForReconcileActuated(env.clients[0], identifier, 'volumeUnavailable', 90000, { afterId });
    expect(await isMountpoint(container, appDir(name)), 'the volume is still mounted').to.equal(false);

    await showFolderVolume(container, appId(name));
    // the reconciler retries the mount on its own timer
    await waitFor(() => isMountpoint(container, appDir(name)), {
      timeout: 120000, interval: 2000, label: 'the genuine image mounted again',
    });
    expect(await fsUuidOf(container, volFile(name)), 'the image mounted is not the one the install made').to.equal(stamp);
    const marker = await execInContainer(container, `test -e ${appDir(name)}/appdata/${MARKER}`);
    expect(marker.exitCode, "the app's own data did not come back with it").to.equal(0);
  });

  it('refuses a foreign filesystem left at the image path and gives the app up, rather than mounting it', async function () {
    this.timeout(240000);

    // The unmount comes last: the node acts on it at once, and has to find the
    // substitute in full. The mount keeps the genuine image until then.
    const afterId = env.clients[0].getLastEventId();
    const r = await execInContainer(
      container,
      `mv ${volFile(name)} ${ASIDE} && fallocate -l 1G ${volFile(name)}`
      + ` && mke2fs -t ext4 ${volFile(name)} >/dev/null 2>&1 && blkid -c /dev/null -o value -s UUID ${volFile(name)}`
      + ` && umount -l ${appDir(name)}`,
    );
    expect(r.exitCode, `substitution failed: ${r.output}`).to.equal(0);
    expect(r.stdout.trim(), 'the substitute has no filesystem of its own, so this proves nothing').to.match(UUID);
    expect(r.stdout.trim(), 'the substitute carries the same stamp, so this proves nothing').to.not.equal(stamp);

    const refused = await waitForReconcileActuated(env.clients[0], identifier, 'volumeUnavailable', 90000, { afterId });
    expect(refused.data.reason, 'why the volume was refused').to.equal('volume_image_unrecognised');

    await waitForAppRemoved(env.clients[0], name, 120000, { afterId });
    expect(await fsUuidOf(container, ASIDE), 'the image moved aside is not the genuine one').to.equal(stamp);
  });
});
