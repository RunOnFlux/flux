// upgrades-from: release
/*
 * A container start that opens the top folder of a volume to settle a file
 * mount, and then fails, leaves the top folder fixed.
 *
 * A container made on the release binds each file mount by its name at the
 * volume's top, and a start settles those names first: it opens the top folder
 * to make a name the folder's file again, then looks at the next. The app here
 * has two file mounts and its node has taken this build with every holder
 * keeping file mounts in the folder, so the top folder is fixed at rest.
 *
 * The state is made between a reconcile pass's own settling and the restart it
 * was asked for, held at `reconciler:beforeRestart`, as a change arriving in
 * that time leaves it: the first mount's name at the top is gone, and the
 * second's file in the folder is a link. The start then opens the top folder for
 * the first and refuses at the second.
 *
 * A second app on the node is the canary: its restart, asked for beside the
 * refused one, happens.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { execInContainer, restoreStartConfig } from '../framework/container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { waitFor } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';
import { volumeRoot } from '../framework/volume-fixture.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

const RING = 0;
const SUBJECT = 1;
const FIRST_FILE = 'a.json';
const SECOND_FILE = 'b.json';
const BEFORE_RESTART = 'reconciler:beforeRestart';
const REFUSED = ['restartRequestFailed', 'startFailed', 'reconcileFailed'];

describe('a start that fails after opening a volume\'s top folder leaves it fixed', function () {
  let env;
  let auth;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const appName = `e2eopenedtop${stamp}`;
  const canaryName = `e2eopenedcanary${stamp}`;
  const identifier = `${appName}_${appName}`;
  const container = `flux${appName}_${appName}`;
  const volume = volumeRoot(appName);
  const subject = () => env.clients[SUBJECT];

  const sh = async (command) => (await execInContainer(subject().container, `sh -c '${command}'`)).stdout.trim();
  const topIsFixed = async () => (await sh(`lsattr -d ${volume}`)).split(' ')[0].includes('i');
  const inode = (relative) => sh(`stat -c "%i %F" ${volume}/${relative} 2>/dev/null`);
  const startedAt = (name = container) => sh(`docker inspect -f "{{.State.StartedAt}} {{.State.Running}}" ${name}`);
  const restart = (name) => subject().request('GET', `/apps/apprestart/${name}`, { headers: { zelidauth: auth.zelidauth } });

  const app = (name) => buildSeedableApp({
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
      containerData: `/appdata|f:${FIRST_FILE}:/etc/${FIRST_FILE}|f:${SECOND_FILE}:/etc/${SECOND_FILE}`,
      cpu: 0.1,
      ram: 100,
      hdd: 1,
      repoauth: '',
    }],
  });

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      tickerAutostart: false,
      nodeImageTags: { [SUBJECT]: BASE_TAG },
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });

    await Promise.all([pushBusybox(appName, 'v1'), pushBusybox(canaryName, 'v1')]);
    await installOnNodes(env, await app(appName), [SUBJECT]);
    await installOnNodes(env, await app(canaryName), [SUBJECT]);
    await waitFor(async () => (await startedAt()).endsWith('true') && (await startedAt(`flux${canaryName}_${canaryName}`)).endsWith('true'), {
      timeout: 300000, interval: 3000, label: 'both apps run on the release',
    });
    // Made on the release: each file mount is bound by its name at the top.
    expect(await sh(`docker inspect -f "{{json .HostConfig}}" ${container}`)).to.include(`${volume}/${FIRST_FILE}`).and.include(`${volume}/${SECOND_FILE}`);

    // This build, with every holder keeping file mounts in the folder.
    await env.upgradeNode(SUBJECT, { tag: env.nodeImageTag(RING), startPatch: { fileMountsInFolderFrom: '8.0.0' } });
    await waitFor(async () => (await topIsFixed())
      && /regular/.test(await inode(`file-mounts/${FIRST_FILE}`)) && /regular/.test(await inode(`file-mounts/${SECOND_FILE}`)), {
      timeout: 300000, interval: 3000, label: 'the top folder is fixed at rest and both file mounts have their place in the folder',
    });
    auth = await authenticate(subject().url, appOwnerKey());
  });

  afterTeardown(async function () {
    if (env) {
      await subject().releaseAllCheckpoints().catch(() => {});
      await restoreStartConfig(subject().container).catch(() => {});
    }
    await env?.teardown();
  });

  it('refuses the start at the second file mount, with the top folder fixed again and the first mount settled', async function () {
    this.timeout(600000);
    const mark = subject().getLastEventId();
    const running = await startedAt();
    const canaryBefore = await startedAt(`flux${canaryName}_${canaryName}`);
    await subject().holdCheckpoint(BEFORE_RESTART, identifier);
    // The request is answered once the restart has been tried, so it is not waited for while the restart is held.
    const asked = restart(appName);
    asked.catch(() => {});
    await subject().waitForEvent('checkpoint:held', (d) => d.name === BEFORE_RESTART && d.key === identifier, 180000, { afterId: mark });

    // The first mount's name at the top is gone; the second's file in the folder is a link.
    const made = await execInContainer(subject().container,
      `sh -c 'chattr -i ${volume} && rm ${volume}/${FIRST_FILE} && chattr +i ${volume} && rm ${volume}/file-mounts/${SECOND_FILE} && ln -s /etc/hostname ${volume}/file-mounts/${SECOND_FILE}'`);
    expect(made.exitCode, `FIXTURE: ${made.output}`).to.equal(0);
    expect(await topIsFixed(), 'FIXTURE: the top folder is fixed before the start').to.equal(true);

    await subject().releaseCheckpoint(BEFORE_RESTART, identifier);
    const outcome = await subject().waitForEvent(
      'reconciler:actuated', (d) => d.identifier === identifier && (d.action === 'restarted' || REFUSED.includes(d.action)), 180000, { afterId: mark },
    );
    expect((await asked).status).to.equal(200);
    expect(REFUSED, JSON.stringify(outcome.data)).to.include(outcome.data.action);
    expect(outcome.data.reason).to.match(/not a plain file/);

    // The start opened the top folder for the first mount before it refused.
    expect(await inode(FIRST_FILE), 'the first mount\'s name at the top').to.equal(await inode(`file-mounts/${FIRST_FILE}`));
    expect(await topIsFixed(), 'the top folder after the refused start').to.equal(true);
    expect(await startedAt(), 'the container that ran keeps running as it was').to.equal(running);

    expect((await restart(canaryName)).status).to.equal(200);
    await subject().waitForEvent(
      'reconciler:actuated', (d) => d.identifier === `${canaryName}_${canaryName}` && d.action === 'restarted', 180000, { afterId: mark },
    );
    expect(await startedAt(`flux${canaryName}_${canaryName}`), 'the canary restarted').to.not.equal(canaryBefore);
  });
});
