// upgrades-from: release
/*
 * The standby of a `g:` app, redeployed on this build while its primary is on the release,
 * takes the app over with the file mount its primary last wrote.
 *
 * Two nodes hold a `g:` app with a file mount, both on the release. The standby takes this
 * build and is redeployed: its new container mounts the file from the file-mounts folder,
 * which the standby's volume does not have, since only a holder whose folder sends makes
 * it. The primary changes the file, and goes. The standby runs the app, which reads the
 * change, and its volume has the file in the folder and at the top as one.
 *
 * Real syncthing, because what reaches the standby's volume is the subject.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { crashFluxos, releaseFluxos } from '../framework/container.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import {
  bootReleaseHolders, releaseVolume, FILE, RING, OTHER, HOLDER, SYNC_MS,
} from '../framework/release-volumes.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

describe('a standby redeployed while its primary is on the release', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const app = releaseVolume(() => env, 'g', 'data');
  const client = (node) => env.clients[node];
  const containerId = () => app.sh(OTHER, `docker inspect -f "{{.Id}}" ${app.container}`);

  before(async function () {
    this.timeout(1200000);
    env = await bootReleaseHolders(this, BASE_TAG);
    await app.place();
    await env.upgradeNode(OTHER, { tag: env.nodeImageTag(RING) });
    await waitFor(async () => (await app.ignores(OTHER)).includes('/*'), {
      timeout: SYNC_MS, interval: 2000, label: 'fixture: the standby ignores every name nothing names',
    });
    expect(await app.inode(OTHER, `file-mounts/${FILE}`), 'fixture: a file-mounts entry on the standby').to.equal('');
  });

  afterTeardown(async function () {
    if (env) await releaseFluxos(client(HOLDER).container).catch(() => {});
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('is redeployed with its volume and its files kept', async function () {
    this.timeout(SYNC_MS + 120000);
    const before = await containerId();
    const { zelidauth } = await authenticate(client(OTHER).url, appOwnerKey());
    const body = await client(OTHER).redeployComponent(app.name, app.name, zelidauth);
    const statuses = [...body.matchAll(/"status"\s*:\s*"([^"]*)"/g)].map((match) => match[1]);
    expect(statuses.at(-1), `the redeploy did not finish: ${body.slice(-500)}`).to.equal('success');
    expect(await containerId(), 'canary: the container is a new one').to.not.equal(before);
    expect(await app.sh(OTHER, `docker inspect -f "{{json .HostConfig.Mounts}}" ${app.container}`), 'what the new container mounts').to.include(`file-mounts/${FILE}`);
    expect(await app.holds(OTHER), 'the save on the standby').to.equal(true);
  });

  it('takes the change its primary makes on the release, and the app over with it', async function () {
    this.timeout(4 * SYNC_MS + 300000);
    await app.appWrites(HOLDER, 'changed-on-the-release');
    await app.arrives(OTHER, FILE, 'changed-on-the-release', 'the change made on the release');
    await app.inSync(OTHER);
    // The primary's FluxOS and its container go, with no announcement.
    await crashFluxos(client(HOLDER).container, { hold: true });
    await app.sh(HOLDER, `docker kill ${app.container}`);
    await electMaster(app.name, client(OTHER).ip);
    await waitForUp(client(OTHER), app.name, 'the standby runs the app', { timeout: 2 * SYNC_MS, interval: 3000 });

    expect(await app.inApp(OTHER, `cat /etc/${FILE}`), 'the file its app reads').to.equal('changed-on-the-release');
    expect(await app.inApp(OTHER, 'cat /appdata/world.sav'), 'the save its app reads').to.equal('world-1');
    await app.oneFile(OTHER);
    expect(await app.conflicts(OTHER), 'conflict copies on the standby').to.equal('0');
  });
});
