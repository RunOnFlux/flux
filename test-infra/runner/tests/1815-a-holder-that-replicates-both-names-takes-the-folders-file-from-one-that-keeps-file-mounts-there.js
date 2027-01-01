/*
 * A holder that replicates a file mount under both of its names takes the
 * folder's file from a holder that keeps file mounts in the folder, and the name
 * at its volume's top follows.
 *
 * Two nodes hold an `r:` app with a file mount. One has fileMountsInFolderFrom at
 * its floor: it replicates the folder's file alone. The other has the floor below
 * it, so an earlier release may still hold the app beside it: it replicates the
 * folder's file and the name at the top. A change from the first reaches the
 * second as the folder's file only, replaced by a rename, which leaves the name
 * at the top the file it was. Of those two copies the second holder's next
 * reconcile pass takes the one syncthing changed last, the folder's; taking the
 * other would put the earlier content back and send it to the first holder as
 * the newer change.
 *
 * Real syncthing, because the claim is what crossed between two nodes and what
 * syncthing recorded of it.
 *
 * While syncthing cannot be asked which copy it changed last, the holder takes
 * neither: both stay as they are until syncthing answers again.
 *
 * Not established here: the copy at the top taken when it changed last, which
 * needs a holder on an earlier release (1813).
 */
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { waitFor, waitForFolderTakenOn } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolders, scanFolder, stopDaemon, startDaemon,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const IN_FOLDER = 1; // keeps file mounts in the folder
const BOTH_NAMES = 2; // an earlier release may hold the app beside it
const HOLDERS = [IN_FOLDER, BOTH_NAMES];
const FILE = 'settings.json';
const KEPT = `file-mounts/${FILE}`;
const SYNC_MS = 240000;

describe('a holder that replicates both names takes the folder\'s file', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2efmpair${Date.now()}`;
  const {
    identifier, folderId, container, volume, sh, inApp, read, topIsFixed, ignores, conflicts, arrives, oneFile, inSync, restartApp, appWrites,
  } = fileMountHolders(() => env, { appName, file: FILE, syncMs: SYNC_MS });

  before(async function () {
    this.timeout(900000);
    env = await createTestEnv({
      hookCtx: this,
      nodes: 3,
      syncthing: 'binary',
      tickerAutostart: false,
      configOverrides: {
        fluxapps: { minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() } },
      },
      nodeConfigOverrides: { [IN_FOLDER]: { fileMountsInFolderFrom: '8.0.0' } },
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((i) => waitFor(() => isDaemonUp(env.clients[i]), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${i}`,
    })));

    await pushBusybox(appName, 'v1');
    const app = await buildSeedableSyncthingApp({ name: appName, mode: 'r', extraMounts: [`f:${FILE}:/etc/${FILE}`] });
    const marks = HOLDERS.map((i) => env.clients[i].getLastEventId());
    await installOnNodes(env, app, HOLDERS);
    await Promise.all(HOLDERS.map((i, k) => waitForFolderTakenOn(env.clients[i], identifier, 180000, { afterId: marks[k] })));
    await waitFor(async () => {
      const types = await Promise.all(HOLDERS.map(async (i) => (await getFolders(env.clients[i]).catch(() => []))
        .find((folder) => folder.id === folderId)?.type));
      return types.every((type) => type === 'sendreceive');
    }, { timeout: 420000, interval: 5000, label: 'both holders send and receive the folder' });

    // A start fixes the top folder for as long as it lasts: the folder is read at rest once each holder's start has ended.
    await Promise.all(HOLDERS.map((i, k) => env.clients[i].waitForEvent(
      'reconciler:actuated', (d) => d.identifier === identifier && d.action === 'started', 300000, { afterId: marks[k] },
    )));

    // The two holders differ in what the property turns on, and in nothing else.
    expect(await ignores(IN_FOLDER), 'the holder that keeps file mounts in the folder').to.include('!/file-mounts').and.not.include(`!/${FILE}`);
    expect(await ignores(BOTH_NAMES), 'the holder an earlier release may sit beside').to.include.members(['!/file-mounts', `!/${FILE}`]);
    expect([await topIsFixed(IN_FOLDER), await topIsFixed(BOTH_NAMES)]).to.deep.equal([true, false]);
    await Promise.all(HOLDERS.map(oneFile));
  });

  afterTeardown(async function () {
    await env?.teardown();
  });

  it('carries what the app writes on the holder that replicates both names to the folder of the other', async function () {
    this.timeout(2 * SYNC_MS + 240000);
    await appWrites(BOTH_NAMES, 'set-beside-an-earlier-release');

    await arrives(IN_FOLDER, KEPT, 'set-beside-an-earlier-release', 'the settings, as the folder\'s file');
    await oneFile(IN_FOLDER);
    await inSync(IN_FOLDER);
    await inSync(BOTH_NAMES);
  });

  it('takes the folder\'s file the other holder sent, and its name at the top follows', async function () {
    this.timeout(3 * SYNC_MS + 240000);
    const mark = env.clients[BOTH_NAMES].getLastEventId();
    await appWrites(IN_FOLDER, 'set-in-the-folder');

    await arrives(BOTH_NAMES, KEPT, 'set-in-the-folder', 'the settings, as the folder\'s file');
    const settled = await env.clients[BOTH_NAMES].waitForEvent(
      'volume:fileMountSettled', (d) => d.volume === container && d.name === FILE, SYNC_MS, { afterId: mark },
    );
    expect(settled.data.file, 'the copy both names became').to.equal('folder');
    await oneFile(BOTH_NAMES);
    expect(await read(BOTH_NAMES, FILE), 'under the name an earlier release reads').to.equal('set-in-the-folder');

    await inSync(BOTH_NAMES);
    await inSync(IN_FOLDER);
    expect(await read(IN_FOLDER, KEPT), 'the holder that sent it still holds it').to.equal('set-in-the-folder');
  });

  it('starts its container on the file it took, with the top folder open again afterwards', async function () {
    this.timeout(SYNC_MS + 240000);
    await restartApp(BOTH_NAMES);

    await waitFor(async () => (await inApp(BOTH_NAMES, `cat /etc/${FILE}`)) === 'set-in-the-folder', {
      timeout: 60000, interval: 2000, label: 'the restarted container reads the file its holder took',
    });
    expect(await topIsFixed(BOTH_NAMES), 'open at rest while an earlier release may replace the name at the top').to.equal(false);
  });

  it('takes neither copy while syncthing cannot be asked which changed last, and the folder\'s once it can', async function () {
    this.timeout(3 * SYNC_MS + 240000);
    const holder = env.clients[BOTH_NAMES];
    const placed = 'placed-and-not-yet-recorded';
    let mark;
    await stopDaemon(holder);
    try {
      // As syncthing leaves a change it has put in place and not recorded: a new file under the folder's name.
      await sh(BOTH_NAMES, `cd ${volume} && printf ${placed} > file-mounts/.placing && mv -f file-mounts/.placing ${KEPT}`);
      mark = holder.getLastEventId();
      // The reconciler makes a file mount's two names one file on every pass it makes of the component.
      await waitFor(() => holder.getEventBuffer().some((e) => e.id > mark && e.event === 'reconciler:swept'), {
        timeout: 180000, interval: 1000, label: 'the reconciler has swept since the copies came apart',
      });
      expect(await read(BOTH_NAMES, KEPT), 'the folder\'s copy while syncthing cannot be asked').to.equal(placed);
      expect(await read(BOTH_NAMES, FILE), 'the copy at the top while syncthing cannot be asked').to.equal('set-in-the-folder');
      expect(holder.getEventBuffer().filter((e) => e.id > mark && e.event === 'volume:fileMountSettled' && e.data?.volume === container), 'copies taken meanwhile').to.deep.equal([]);
    } finally {
      if (!(await isDaemonUp(holder))) await startDaemon(holder);
    }

    const settled = await holder.waitForEvent(
      'volume:fileMountSettled', (d) => d.volume === container && d.name === FILE, SYNC_MS, { afterId: mark },
    );
    expect(settled.data.file, 'the copy both names became once syncthing answered').to.equal('folder');
    await oneFile(BOTH_NAMES);
    expect(await read(BOTH_NAMES, FILE), 'under the name an earlier release reads').to.equal(placed);
    await scanFolder(holder, folderId);
    await arrives(IN_FOLDER, KEPT, placed, 'the settings, as the folder\'s file');
    await inSync(BOTH_NAMES);
    await inSync(IN_FOLDER);
  });

  it('carries the next change back, and leaves one copy of every file on both holders', async function () {
    this.timeout(2 * SYNC_MS + 240000);
    await appWrites(BOTH_NAMES, 'set-beside-an-earlier-release-again');

    await arrives(IN_FOLDER, KEPT, 'set-beside-an-earlier-release-again', 'the settings, as the folder\'s file');
    await inSync(IN_FOLDER);
    await inSync(BOTH_NAMES);
    expect(await Promise.all(HOLDERS.map(conflicts))).to.deep.equal(HOLDERS.map(() => '0'));
  });
});
