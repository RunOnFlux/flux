/*
 * The folder of a mount an update drops is moved into `backup/unclaimed` on a
 * holder only while syncthing there does not replicate it, by what syncthing has
 * and not by what the updated specification says.
 *
 * Two nodes hold the apps, each with a directory mount `mods` holding a file:
 *   - `r:`, `s:` and `g:` apps are updated on one holder to one that neither
 *     replicates nor has the mount. That holder's syncthing monitor is held, so its
 *     syncthing still has the folder and still replicates `mods` when the updated
 *     component is reconciled;
 *   - an app that never replicated, and an `r:` app that keeps replicating, drop the
 *     mount while the holder's syncthing is down;
 *   - an app that did not replicate drops the mount and begins to.
 * Each time nothing is deleted on the other holder, whose specification still has
 * the mount and whose container runs on it, and each holder ends with its own copy.
 *
 * Real syncthing, because every claim is about what crossed between two nodes.
 */
import { describe, it, before, afterEach } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableApp, buildSeedableUpdate } from '../framework/seed-helper.js';
import { deliverApp } from '../framework/app-delivery.js';
import { dbClient } from '../framework/db-client.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries, MONITOR_BEFORE_FOLDERS } from '../framework/stray-entries.js';
import {
  isDaemonUp, getFolders, scanFolder, startDaemon, stopDaemon,
} from '../framework/syncthing-real.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { REGISTRY_REPO_HOST } from '../framework/subnet-config.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const UPDATED = 1; // takes each update first; the primary of the g: app
const OTHER = 2;
const HOLDERS = [UPDATED, OTHER];
const SYNC_MS = 300000;

describe('an update that stops a volume replicating takes nothing from the other holder', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const stamp = Date.now();
  const client = (i) => env.clients[i];
  const app = (tag, mode) => {
    const name = `e2estop${tag}${stamp}`;
    const holders = fileMountHolders(() => env, { appName: name, file: 'unused', syncMs: SYNC_MS });
    return {
      name, mode, spec: null, ...holders, strays: strayEntries(() => env, holders, SYNC_MS),
    };
  };
  const stopping = [app('r', 'r:'), app('s', 's:'), app('g', 'g:')];
  const plain = app('never', '');
  const keeps = app('keeps', 'r:');
  const begins = app('begins', '');
  const ALL = [...stopping, plain, keeps, begins];

  const kept = (a, i) => a.read(i, 'mods/kept.txt');
  const unclaimed = (a, i) => a.read(i, 'backup/unclaimed/mods/kept.txt');
  const hasFolder = async (a, i) => (await getFolders(client(i))).some((folder) => folder.id === a.folderId);
  const stays = (a, reason) => client(UPDATED).getDecisionCount('volume:unclaimedStays', a.identifier, reason);
  async function update(a, containerData, i) {
    if (!a.updated) a.updated = await buildSeedableUpdate(a.spec, (spec) => { spec.compose[0].containerData = containerData; });
    await deliverApp(env, a.updated, [i]);
    await waitFor(async () => (await dbClient(i + 1).localApp(a.name))?.hash === a.updated.spec.hash, {
      timeout: SYNC_MS, interval: 2000, label: `node ${i} runs ${a.name} without the mount`,
    });
  }
  // The updated component has been reconciled whole, and whatever that left has been scanned and sent.
  async function reconciledAndSent(a) {
    await a.strays.reconciled(UPDATED, await a.strays.reconcilePasses(UPDATED));
    await scanFolder(client(UPDATED), a.folderId);
    await a.inSync(OTHER);
  }
  // A node whose syncthing is down goes out of service, and takes no update until it is back in.
  async function syncthingBack() {
    if (!await isDaemonUp(client(UPDATED)).catch(() => false)) await startDaemon(client(UPDATED));
    await waitFor(async () => (await client(UPDATED).getDOSState()).data.dosState === 0, {
      timeout: 110000, interval: 2000, label: 'the updated holder is in service',
    });
  }
  const movedOn = (i, a, from) => a.strays.moved(i, from, ['mods']);

  before(async function () {
    this.timeout(1800000);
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
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(client(i)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));
    await resetFdm();
    await Promise.all(ALL.map((a) => pushBusybox(a.name, 'v1')));
    await electMaster(stopping[2].name, client(UPDATED).ip);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of ALL) {
      // eslint-disable-next-line no-await-in-loop
      a.spec = await buildSeedableApp({
        env,
        name: a.name,
        instances: 2,
        compose: [{
          name: a.name,
          description: 'busybox with a directory mount',
          repotag: `${REGISTRY_REPO_HOST}/${a.name}:v1`,
          ports: [],
          domains: [''],
          environmentParameters: [],
          commands: [],
          containerPorts: [80],
          containerData: `${a.mode}/appdata|m:mods:/mods`,
          cpu: 0.1,
          ram: 100,
          hdd: 1,
          repoauth: '',
        }],
      });
      // eslint-disable-next-line no-restricted-syntax
      for (const i of HOLDERS) {
        // eslint-disable-next-line no-await-in-loop
        await installOnNodes(env, a.spec, [i]);
        // eslint-disable-next-line no-await-in-loop
        if (a.mode !== 'g:' || i === UPDATED) await waitForUp(client(i), a.name, `${a.name} runs on node ${i}`, { timeout: 600000, interval: 3000 });
      }
      if (a.mode) {
        // eslint-disable-next-line no-await-in-loop
        await a.strays.types(HOLDERS, ['sendreceive', a.mode === 'g:' ? 'receiveonly' : 'sendreceive'], `${a.name}: its folders`);
        // eslint-disable-next-line no-await-in-loop
        await a.sh(UPDATED, `echo kept > ${a.volume}/mods/kept.txt`);
        // eslint-disable-next-line no-await-in-loop
        await scanFolder(client(UPDATED), a.folderId);
        // eslint-disable-next-line no-await-in-loop
        await a.arrives(OTHER, 'mods/kept.txt', 'kept', 'the file in the mount');
      } else {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(HOLDERS.map((i) => a.sh(i, `echo kept > ${a.volume}/mods/kept.txt`)));
      }
    }
  });

  afterEach(async function () {
    this.timeout(240000);
    await client(UPDATED).releaseAllCheckpoints().catch(() => {});
    await syncthingBack();
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('where it replicated, the mount\'s folder stays until syncthing has let the volume go, and the other holder keeps its own', async function () {
    this.timeout(6 * SYNC_MS + 900000);
    const from = client(UPDATED).getLastEventId();
    await client(UPDATED).holdCheckpoint(MONITOR_BEFORE_FOLDERS);
    await client(UPDATED).waitForEvent('checkpoint:held', (d) => d.name === MONITOR_BEFORE_FOLDERS, SYNC_MS, { afterId: from });
    // eslint-disable-next-line no-restricted-syntax
    for (const a of stopping) {
      // eslint-disable-next-line no-await-in-loop
      await update(a, '/appdata', UPDATED);
      // eslint-disable-next-line no-await-in-loop
      await reconciledAndSent(a);
      // eslint-disable-next-line no-await-in-loop
      expect(await hasFolder(a, UPDATED), `${a.name} FIXTURE: syncthing still has the folder`).to.equal(true);
      // eslint-disable-next-line no-await-in-loop
      expect(await kept(a, UPDATED), `${a.name}: the dropped mount's folder, still replicated`).to.equal('kept');
      expect(a.strays.moves(UPDATED, from, ['mods']), `${a.name}: moves`).to.have.lengthOf(0);
      // eslint-disable-next-line no-await-in-loop
      expect(await stays(a, 'replicates'), `${a.name} canary: the move was considered`).to.be.greaterThan(0);
      // eslint-disable-next-line no-await-in-loop
      expect(await kept(a, OTHER), `${a.name}: the mount on the other holder`).to.equal('kept');
    }

    await client(UPDATED).releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of stopping) {
      // eslint-disable-next-line no-await-in-loop
      await movedOn(UPDATED, a, from);
      // eslint-disable-next-line no-await-in-loop
      expect(await hasFolder(a, UPDATED), `${a.name}: syncthing has let the volume go`).to.equal(false);
      // eslint-disable-next-line no-await-in-loop
      expect(await unclaimed(a, UPDATED), `${a.name}: what the updated holder moved`).to.equal('kept');
      // eslint-disable-next-line no-await-in-loop
      await scanFolder(client(OTHER), a.folderId);
      // eslint-disable-next-line no-await-in-loop
      expect(await kept(a, OTHER), `${a.name}: the mount on the other holder, after the move`).to.equal('kept');
    }
  });

  it('and the other holder moves its own once it takes the update', async function () {
    this.timeout(3 * SYNC_MS + 600000);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of stopping) {
      const from = client(OTHER).getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      await update(a, '/appdata', OTHER);
      // eslint-disable-next-line no-await-in-loop
      await movedOn(OTHER, a, from);
      // eslint-disable-next-line no-await-in-loop
      expect([await unclaimed(a, UPDATED), await unclaimed(a, OTHER)], a.name).to.deep.equal(['kept', 'kept']);
    }
  });

  it('while syncthing is down nothing is moved, whether the app replicates or never did, and all of it is once it is back', async function () {
    this.timeout(4 * SYNC_MS + 600000);
    const from = client(UPDATED).getLastEventId();
    await stopDaemon(client(UPDATED));
    await Promise.all([update(plain, '/appdata', UPDATED), update(keeps, 'r:/appdata', UPDATED)]);
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [plain, keeps]) {
      // eslint-disable-next-line no-await-in-loop
      await waitFor(async () => (await stays(a, 'syncthingSilent')) > 0, {
        timeout: 120000, interval: 1000, label: `${a.name}: the move was considered, and syncthing did not answer`,
      });
      // eslint-disable-next-line no-await-in-loop
      expect(await kept(a, UPDATED), `${a.name}: the dropped mount's folder`).to.equal('kept');
      expect(a.strays.moves(UPDATED, from, ['mods']), `${a.name}: moves`).to.have.lengthOf(0);
    }
    expect(await isDaemonUp(client(UPDATED)).catch(() => false), 'FIXTURE: syncthing is down').to.equal(false);

    await syncthingBack();
    // eslint-disable-next-line no-restricted-syntax
    for (const a of [plain, keeps]) {
      // eslint-disable-next-line no-await-in-loop
      await movedOn(UPDATED, a, from);
      // eslint-disable-next-line no-await-in-loop
      expect(await unclaimed(a, UPDATED), a.name).to.equal('kept');
    }
    await keeps.strays.crosses(UPDATED, OTHER, 'after-the-move');
    await keeps.inSync(OTHER);
    expect(await kept(keeps, OTHER), 'the mount on the other holder of the app that still replicates').to.equal('kept');
    expect(await kept(plain, OTHER), 'the mount on the other holder of the app that never did').to.equal('kept');
  });

  it('where it begins to replicate, each holder keeps its own copy of the dropped mount', async function () {
    this.timeout(4 * SYNC_MS + 600000);
    // eslint-disable-next-line no-restricted-syntax
    for (const i of HOLDERS) {
      const from = client(i).getLastEventId();
      // eslint-disable-next-line no-await-in-loop
      await update(begins, 'r:/appdata', i);
      // eslint-disable-next-line no-await-in-loop
      await movedOn(i, begins, from);
    }
    await begins.strays.types(HOLDERS, ['sendreceive', 'sendreceive'], 'both holders send and receive');
    await begins.strays.crosses(UPDATED, OTHER, 'it-replicates');
    await begins.inSync(OTHER);
    expect(await Promise.all(HOLDERS.map((i) => unclaimed(begins, i)))).to.deep.equal(['kept', 'kept']);
  });
});
