/*
 * A forced redeploy of a replicated component whose volume another component
 * mounts: the holder's new volume fills from the other holder, which keeps all it
 * had, and what is written on the redeployed holder afterwards replicates.
 *
 * Two nodes hold two apps. In each, `data` replicates and `web` mounts its folder,
 * a directory and a file of it. In the first (`r:`) both holders run `data`; in the
 * second (`g:`) the redeployed holder is the standby, where `web` runs and `data`
 * does not. `web` starts on the new volume while it is empty, and makes the
 * directory and the file it mounts: neither may reach the other holder.
 *
 * Real syncthing, because every claim is about what crossed between two nodes.
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp } from '../framework/seed-helper.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { sharedVolumeCompose, sharedVolumeOn, FILE } from '../framework/shared-volume.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { isDaemonUp, getFolders, scanFolder } from '../framework/syncthing-real.js';
import { waitFor } from '../framework/wait.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';
import { authenticate } from '../auth.js';
import { appOwnerKey } from '../framework/keys.js';

const KEEPER = 1;
const REDEPLOYED = 2;
const HOLDERS = [KEEPER, REDEPLOYED];
const SYNC_MS = 300000;
// Where web's three mounts are in the volume.
const PLACES = ['appdata/kept', 'conf/kept', `file-mounts/${FILE}`, FILE];

describe('a replaced volume two components share fills again from the other holder', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const describeApp = (name, mode) => {
    const on = Object.fromEntries(HOLDERS.map((i) => [i, sharedVolumeOn(() => env.clients[i], name)]));
    const folderId = `fluxdata_${name}`;
    const types = (wanted, label) => waitFor(async () => {
      const seen = await Promise.all(HOLDERS.map(async (i) => (await getFolders(env.clients[i]).catch(() => []))
        .find((folder) => folder.id === folderId)?.type));
      return seen.every((type, k) => type === wanted[k]);
    }, { timeout: 600000, interval: 4000, label: `${name}: ${label}` });
    const heldBy = async (i) => Object.fromEntries(await Promise.all(PLACES.map(async (place) => [place, await on[i].read(place)])));
    const all = (content) => Object.fromEntries(PLACES.map((place) => [place, content]));
    const reaches = (i, content, label) => waitFor(async () => {
      await scanFolder(env.clients[i], folderId).catch(() => {});
      return Object.values(await heldBy(i)).every((value) => value === content);
    }, { timeout: SYNC_MS, interval: 3000, label: `${name}: ${label}` });
    async function redeployData(i) {
      const { zelidauth } = await authenticate(env.clients[i].url, appOwnerKey());
      const body = await env.clients[i].redeployComponent(name, 'data', zelidauth, { force: true });
      const statuses = [...body.matchAll(/"status"\s*:\s*"([^"]*)"/g)].map((match) => match[1]);
      expect(statuses.at(-1), `the redeploy did not finish: ${body.slice(-500)}`).to.equal('success');
    }
    const conflicts = (i) => on[i].sh(`find ${on[i].volume} -name "*sync-conflict*" | wc -l`);
    return {
      name, mode, on, folderId, types, heldBy, all, reaches, redeployData, conflicts,
    };
  };
  const both = describeApp(`e2esharedr${stamp}`, 'r:');
  const standby = describeApp(`e2esharedg${stamp}`, 'g:');

  before(async function () {
    this.timeout(1500000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(env.clients[i]), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();
    await Promise.all([both, standby].map((app) => pushBusybox(app.name, 'v1')));
    const built = (app) => buildSeedableApp({
      env, name: app.name, instances: 2, compose: sharedVolumeCompose(app.name, { mode: app.mode }),
    });

    await installOnNodes(env, await built(both), HOLDERS);
    await both.types(['sendreceive', 'sendreceive'], 'both holders send and receive');
    await Promise.all(HOLDERS.map((i) => both.on[i].run(['data', 'web', 'side'], `${both.name} runs on node ${i}`)));

    const spec = await built(standby);
    await electMaster(standby.name, env.clients[KEEPER].ip);
    await installOnNodes(env, spec, [KEEPER]);
    await standby.on[KEEPER].run(['data', 'web', 'side'], 'the primary runs');
    await installOnNodes(env, spec, [REDEPLOYED]);
    await standby.types(['sendreceive', 'receiveonly'], 'the primary sends and the standby receives');
    await standby.on[REDEPLOYED].run(['web', 'side'], 'web runs on the standby');

    // eslint-disable-next-line no-restricted-syntax
    for (const app of [both, standby]) {
      // eslint-disable-next-line no-await-in-loop
      await app.on[KEEPER].put('first');
      // eslint-disable-next-line no-await-in-loop
      await app.reaches(KEEPER, 'first', 'the keeper holds what web wrote');
      // eslint-disable-next-line no-await-in-loop
      await app.reaches(REDEPLOYED, 'first', 'the other holder has it');
    }
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('where both holders run it: nothing is lost on either, and what is written after reaches the other', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    const here = both.on[REDEPLOYED];
    const [data, web] = [await here.id('data'), await here.startedAt('web')];

    await both.redeployData(REDEPLOYED);
    await here.run(['data', 'web', 'side'], 'every component runs on the redeployed holder', 600000);
    expect(await here.id('data'), 'canary: data was made again').to.not.equal(data);
    expect(await here.startedAt('web'), 'canary: web was restarted').to.not.equal(web);
    await here.expectOneFilesystem('on the redeployed holder');

    await both.reaches(REDEPLOYED, 'first', 'the new volume fills from the other holder');
    await both.types(['sendreceive', 'sendreceive'], 'both holders send and receive again');
    expect(await both.heldBy(KEEPER), 'what the other holder keeps').to.deep.equal(both.all('first'));

    // A container holds the file it was started on; the folder and the directory are read by name.
    await here.inApp('web', 'sh -c "echo second > /shared/kept; echo second > /conf/kept"');
    await scanFolder(env.clients[REDEPLOYED], both.folderId);
    await waitFor(async () => {
      const held = await both.heldBy(KEEPER);
      return held['appdata/kept'] === 'second' && held['conf/kept'] === 'second';
    }, { timeout: SYNC_MS, interval: 3000, label: 'what web writes on the redeployed holder reaches the other' });
    expect(await Promise.all(HOLDERS.map(both.conflicts)), 'conflict copies').to.deep.equal(['0', '0']);
  });

  it('on a standby: web is on the new volume, data stays down, and the primary keeps all it had', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    const here = standby.on[REDEPLOYED];
    const primary = standby.on[KEEPER];
    const [data, primaryStarted] = [await here.id('data'), await primary.startedAt('data')];
    expect(await here.isRunning('data'), 'fixture: data does not run on the standby').to.equal(false);

    await standby.redeployData(REDEPLOYED);
    await here.run(['web', 'side'], 'web runs on the standby', 600000);
    expect(await here.id('data'), 'canary: data was made again').to.not.equal(data);
    const seen = await here.filesystems();
    expect([seen.shared, seen.conf, seen.file], 'web is not on the node\'s volume').to.deep.equal([seen.node, seen.node, seen.node]);

    await standby.reaches(REDEPLOYED, 'first', 'the new volume fills from the primary');
    expect(await standby.heldBy(KEEPER), 'what the primary keeps').to.deep.equal(standby.all('first'));
    expect(await here.isRunning('data'), 'data runs on the standby').to.equal(false);
    expect(await primary.startedAt('data'), 'the primary was restarted').to.equal(primaryStarted);
    expect(await Promise.all(HOLDERS.map(standby.conflicts)), 'conflict copies').to.deep.equal(['0', '0']);
  });
});
