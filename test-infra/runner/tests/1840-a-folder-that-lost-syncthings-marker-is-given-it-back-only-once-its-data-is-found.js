/*
 * A folder that lost syncthing's marker is scanned as soon as FluxOS has made the marker
 * again where it only receives, and is left to syncthing's own rescan where it sends.
 *
 * Syncthing puts a folder without its `.stfolder` in error and leaves the error only at a
 * scan, which comes on its rescan interval: fifteen minutes, eleven at the soonest. A scan
 * of a folder that sends publishes as deletions whatever its volume no longer holds. A
 * `g:` app on two holders, the primary's folder sending and the standby's receiving.
 * Syncthing's own watch of the folder's files is off, since a write it sees brings a scan
 * too. With the monitor held, the marker goes from a holder's volume and syncthing finds
 * it gone; the monitor then makes it:
 *   - on the standby: the folder is out of error within the next passes, and takes the
 *     primary's next save;
 *   - on the primary: the folder is still in error passes later, with the marker there;
 *     the suite's own scan then ends the error, so the marker made is a good one;
 *   - on the primary again, with its save gone too: the standby has the save passes later.
 *
 * Real syncthing, whose error and scan are the subject.
 */
import {
  describe, it, before, afterEach,
} from 'mocha';
import { expect } from 'chai';
import { createTestEnv } from '../framework/test-env.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from '../framework/registry-helper.js';
import { buildSeedableSyncthingApp } from '../framework/seed-helper.js';
import { electMaster, resetFdm } from '../framework/fdm-control.js';
import { waitFor, waitForUp } from '../framework/wait.js';
import { bootAndPeer, installOnNodes } from '../framework/reconciler-suite.js';
import {
  isDaemonUp, getFolderStatus, scanFolder, stopWatching,
} from '../framework/syncthing-real.js';
import { fileMountHolders } from '../framework/file-mount-replication.js';
import { strayEntries, MONITOR_BEFORE_FOLDERS } from '../framework/stray-entries.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const PRIMARY = 1;
const STANDBY = 2;
const HOLDERS = [PRIMARY, STANDBY];
const SYNC_MS = 180000;
const SAVE = 'appdata/world.sav';
const PASSES = 5;

describe('a folder whose marker FluxOS makes again', function () {
  let env;
  dumpLogsOnFailure(() => env);

  const appName = `e2emarker${Date.now()}`;
  const app = fileMountHolders(() => env, { appName, file: 'unused', syncMs: SYNC_MS });
  const passes = strayEntries(() => env, app, SYNC_MS);
  const client = (node) => env.clients[node];
  const state = async (node) => (await getFolderStatus(client(node), app.folderId)).state;
  const hasMarker = async (node) => (await app.inode(node, '.stfolder')) !== '';

  // The marker goes, and what `also` removes; syncthing finds it gone before the monitor may make it.
  async function loseMarker(node, also = '') {
    await stopWatching(client(node), app.folderId);
    await client(node).holdCheckpoint(MONITOR_BEFORE_FOLDERS);
    await waitFor(async () => (await client(node).holdCheckpoint(MONITOR_BEFORE_FOLDERS)).parked.some((entry) => entry.name === MONITOR_BEFORE_FOLDERS), {
      timeout: 60000, interval: 500, label: `node ${node}: the monitor is held before it reads its folders`,
    });
    await app.sh(node, `chattr -i ${app.volume}; rm -rf ${app.volume}/.stfolder ${also}; chattr +i ${app.volume}`);
    expect(await hasMarker(node), 'fixture: the marker').to.equal(false);
    await scanFolder(client(node), app.folderId);
    await waitFor(async () => (await state(node)) === 'error', { timeout: 60000, interval: 500, label: `node ${node}: syncthing holds the folder in error` });
    await client(node).releaseCheckpoint(MONITOR_BEFORE_FOLDERS);
    await waitFor(() => hasMarker(node), { timeout: 60000, interval: 500, label: `node ${node}: FluxOS has made the marker again` });
  }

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
    });
    await mirrorExecutorImage();
    await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
    await Promise.all(HOLDERS.map((node) => waitFor(() => isDaemonUp(client(node)), {
      timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
    })));
    await resetFdm();
    await pushBusybox(appName, 'v1');
    const built = await buildSeedableSyncthingApp({ name: appName, mode: 'g', instances: 2 });
    await electMaster(appName, client(PRIMARY).ip);
    await installOnNodes(env, built, [PRIMARY]);
    await waitForUp(client(PRIMARY), appName, 'the primary runs the app', { timeout: 300000, interval: 3000 });
    await installOnNodes(env, built, [STANDBY]);
    await passes.types(HOLDERS, ['sendreceive', 'receiveonly'], 'the primary sends and the standby receives');
    await app.sh(PRIMARY, `echo world-1 > ${app.volume}/${SAVE}`);
    await scanFolder(client(PRIMARY), app.folderId);
    await app.arrives(STANDBY, SAVE, 'world-1', 'the save');
    await app.inSync(STANDBY);
  });

  // A case that fails leaves no monitor held for the next.
  afterEach(async function () {
    await Promise.all(HOLDERS.map((node) => client(node).releaseAllCheckpoints().catch(() => {})));
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('is scanned at once on the standby, which then takes the next save', async function () {
    this.timeout(2 * SYNC_MS + 120000);
    await loseMarker(STANDBY);
    // Well inside the eleven minutes in which syncthing scans it by itself.
    await waitFor(async () => (await state(STANDBY)) === 'idle', { timeout: 60000, interval: 1000, label: 'the standby\'s folder is out of error' });
    await app.sh(PRIMARY, `echo world-2 > ${app.volume}/${SAVE}`);
    await scanFolder(client(PRIMARY), app.folderId);
    await app.arrives(STANDBY, SAVE, 'world-2', 'the next save');
  });

  it('is left to syncthing\'s own rescan on the primary', async function () {
    this.timeout(2 * SYNC_MS + 120000);
    await loseMarker(PRIMARY);
    await passes.monitored(PRIMARY, PASSES);
    expect(await state(PRIMARY), `the primary's folder, ${PASSES} passes after the marker was made`).to.equal('error');
    await scanFolder(client(PRIMARY), app.folderId);
    await waitFor(async () => (await state(PRIMARY)) === 'idle', { timeout: 60000, interval: 1000, label: 'canary: a scan ends the error' });
  });

  it('takes nothing from the standby when the primary\'s save went with its marker', async function () {
    this.timeout(2 * SYNC_MS + 120000);
    await app.inSync(STANDBY);
    await loseMarker(PRIMARY, `${app.volume}/${SAVE}`);
    expect(await app.read(PRIMARY, SAVE), 'fixture: the save on the primary').to.equal('');
    await passes.monitored(PRIMARY, PASSES);
    expect(await app.read(STANDBY, SAVE), `the save on the standby, ${PASSES} passes after the marker was made`).to.equal('world-2');
  });
});
