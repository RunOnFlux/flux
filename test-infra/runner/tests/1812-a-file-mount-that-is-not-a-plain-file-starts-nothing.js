/*
 * A container is started only on a file mount that is a plain file. A link where
 * the mount's file belongs, whether it leads to a file of the node or stays
 * inside the volume, and a folder there, each refuse the start: the container
 * that was running keeps running as it was, and nothing of the node is touched.
 *
 * Through the file API an owner replaces a file mount with a plain file and with
 * nothing else. The link and the folder are therefore put there directly on the
 * volume, a state a holder on another release can replicate here.
 *
 * A second app on the same node is the canary: asked to restart beside each
 * refusal, it restarts.
 *
 * A file mount's file that is gone is not a refusal: it is the name at the top
 * again, with what it held.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor, waitForOperation } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { execInContainer } from '../framework/container.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { volumeRoot } from '../framework/volume-fixture.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const SUBJECT = 1;
const FILE = 'settings.json';
const REFUSED = ['restartRequestFailed', 'startFailed', 'reconcileFailed'];

describe('a file mount that is not a plain file starts nothing', function () {
  let env;
  let auth;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const appName = `e2enotplain${stamp}`;
  const canaryName = `e2ecanary${stamp}`;
  const identifier = `${appName}_${appName}`;
  const container = `flux${appName}_${appName}`;
  const volume = volumeRoot(appName);
  const stored = `${volume}/file-mounts/${FILE}`;
  const subject = () => env.clients[SUBJECT];

  const sh = async (command) => (await execInContainer(subject().container, `sh -c '${command}'`)).stdout.trim();
  const inApp = (command) => sh(`docker exec ${container} /bin/busybox ${command}`);
  const startedAt = (name = container) => sh(`docker inspect -f "{{.State.StartedAt}} {{.State.Running}}" ${name}`);
  const get = (path) => subject().request('GET', path, { headers: { zelidauth: auth.zelidauth } });
  const post = (path, body) => subject().request('POST', path, { body, headers: { zelidauth: auth.zelidauth } });

  async function moveOntoTheMount(source) {
    const accepted = await post('/apps/moveobject', {
      appname: appName, component: appName, source, destination: FILE, overwrite: true,
    });
    if (accepted.status !== 202) return accepted;
    return { status: 202, job: await waitForOperation(subject(), accepted.data.data.jobId, auth.zelidauth) };
  }

  // Asks for a restart of the app and of the canary, and answers what the node did with each.
  async function restartBoth() {
    const mark = subject().getLastEventId();
    const canaryBefore = await startedAt(`flux${canaryName}_${canaryName}`);
    expect((await get(`/apps/apprestart/${appName}`)).status).to.equal(200);
    expect((await get(`/apps/apprestart/${canaryName}`)).status).to.equal(200);
    const mine = await subject().waitForEvent(
      'reconciler:actuated',
      (d) => d.identifier === identifier && (d.action === 'restarted' || REFUSED.includes(d.action)),
      180000,
      { afterId: mark },
    );
    await subject().waitForEvent(
      'reconciler:actuated', (d) => d.identifier === `${canaryName}_${canaryName}` && d.action === 'restarted', 180000, { afterId: mark },
    );
    expect(await startedAt(`flux${canaryName}_${canaryName}`), 'the canary restarted').to.not.equal(canaryBefore);
    return mine.data ?? mine;
  }

  async function expectRefused(what) {
    const nodeFile = await sh('cksum /etc/hostname');
    const running = await startedAt();
    const outcome = await restartBoth();
    expect(REFUSED, `${what}: ${JSON.stringify(outcome)}`).to.include(outcome.action);
    expect(outcome.reason, what).to.match(/not a plain (file|directory)/);
    expect(await startedAt(), `${what}: the container that ran keeps running as it was`).to.equal(running);
    expect(running.endsWith('true')).to.equal(true);
    expect(await sh('cksum /etc/hostname'), `${what}: the node's file is as it was`).to.equal(nodeFile);
  }

  const app = (name, containerData) => buildSeedableApp({
    name,
    compose: [{
      name,
      description: 'busybox',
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
    }],
  });

  before(async function () {
    this.timeout(600000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
        fileMountsInFolderFrom: '8.0.0',
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });

    await Promise.all([pushBusybox(appName, 'v1'), pushBusybox(canaryName, 'v1')]);
    const mark = subject().getLastEventId();
    await installOnNodes(env, await app(appName, `/appdata|f:${FILE}:/etc/${FILE}|m:mods:/mods`), [SUBJECT]);
    await installOnNodes(env, await app(canaryName, `/appdata|f:${FILE}:/etc/${FILE}`), [SUBJECT]);
    await Promise.all([identifier, `${canaryName}_${canaryName}`].map((one) => subject().waitForEvent(
      'reconciler:actuated', (d) => d.identifier === one && d.action === 'firstRunProven', 240000, { afterId: mark },
    )));
    auth = await authenticate(subject().url, appOwnerKey());
    await inApp(`sh -c "echo the-settings > /etc/${FILE}"`);
    expect(await sh(`cat ${stored}`)).to.equal('the-settings');
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('takes a plain file from its owner in the mount\'s place, and neither a link nor a folder', async function () {
    this.timeout(240000);
    // One applet a call: the image holds busybox alone, with no applet on its path.
    await inApp('ln -s /etc/hostname /mods/to-the-node');
    await inApp('mkdir /mods/a-folder');
    await inApp('sh -c "echo replaced > /mods/plain.json"');
    expect(await sh(`stat -c %F ${volume}/mods/to-the-node ${volume}/mods/a-folder | tr "\\n" ","`)).to.equal('symbolic link,directory,');

    // eslint-disable-next-line no-restricted-syntax
    for (const source of ['mods/to-the-node', 'mods/a-folder']) {
      // eslint-disable-next-line no-await-in-loop
      const refused = await moveOntoTheMount(source);
      expect(refused.data?.status, `${source}: ${JSON.stringify(refused.data ?? refused.job)}`).to.equal('error');
      expect(refused.data.data, source).to.include({ code: 409, name: 'NotAPlainFile' });
    }
    expect(await sh(`stat -c %F ${stored}`), 'the mount is still its plain file').to.equal('regular file');
    expect(await sh(`cat ${stored}`)).to.equal('the-settings');

    const taken = await moveOntoTheMount('mods/plain.json');
    expect(taken.job?.status, JSON.stringify(taken.job ?? taken.data)).to.equal('Succeeded');
    expect(await sh(`cat ${stored}`)).to.equal('replaced');
  });

  // From here the mount's file is changed directly on the volume: what a holder
  // on another release can replicate onto this one, whatever this node's file
  // API refuses.
  it('refuses a link to a file of the node', async function () {
    this.timeout(420000);
    await sh(`rm -f ${stored} && ln -s /etc/hostname ${stored}`);

    await expectRefused('a link to a file of the node');
    expect(await inApp(`cat /etc/${FILE}`), 'the running container still has the file it started with').to.equal('the-settings');
  });

  it('refuses a link that stays inside the volume', async function () {
    this.timeout(420000);
    await inApp('sh -c "echo inside > /appdata/inside.txt"');
    await sh(`rm -f ${stored} && ln -s ../appdata/inside.txt ${stored}`);

    await expectRefused('a link inside the volume');
  });

  it('refuses a folder where the mount\'s file belongs', async function () {
    this.timeout(420000);
    await sh(`rm -f ${stored} && mkdir ${stored}`);

    await expectRefused('a folder');
  });

  it('starts again once a plain file is there, on that file', async function () {
    this.timeout(420000);
    await sh(`rmdir ${stored} && printf mended > ${stored} && chmod 777 ${stored}`);

    const outcome = await restartBoth();
    expect(outcome.action, JSON.stringify(outcome)).to.equal('restarted');
    await waitFor(async () => (await inApp(`cat /etc/${FILE}`)) === 'mended', {
      timeout: 60000, interval: 2000, label: 'the restarted container reads the plain file',
    });
  });

  it('makes a file mount\'s file that is gone the name at the top again, with what it held', async function () {
    this.timeout(420000);
    await sh(`rm -f ${stored}`);

    const outcome = await restartBoth();
    expect(outcome.action, JSON.stringify(outcome)).to.equal('restarted');
    expect(await sh(`cat ${stored}`)).to.equal('mended');
    expect(await sh(`stat -c %i ${stored}`)).to.equal(await sh(`stat -c %i ${volume}/${FILE}`));
  });
});
