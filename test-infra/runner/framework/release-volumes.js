// Apps with a file mount nothing was ever written to, on volumes the release made: the
// file mount is an empty file at the volume's top, and there is no file-mounts folder.
// Each app's volume holds one of CONTENTS beside it. What a suite needs to place them on
// two holders, and to tell whether a holder that has started FluxOS again judged a folder
// as one whose data is gone. Real syncthing, whose index is what is judged.
import { expect } from 'chai';
import { createTestEnv } from './test-env.js';
import {
  crashFluxos, isAppContainerRunning, patchConfigAtNextStart, releaseFluxos,
} from './container.js';
import { pushBusybox, mirrorExecutorImage, executorImageReference } from './registry-helper.js';
import { buildSeedableSyncthingApp } from './seed-helper.js';
import { electMaster, resetFdm } from './fdm-control.js';
import { waitFor, waitForUp } from './wait.js';
import { bootAndPeer, installOnNodes } from './reconciler-suite.js';
import {
  isDaemonUp, getFolders, getFolderStatus, holdsEveryFile, scanFolder, stopWatching,
} from './syncthing-real.js';
import { fileMountHolders } from './file-mount-replication.js';
import { lostVolumes } from './lost-volume.js';

export const RING = 0;
export const OTHER = 1; // the second holder: receives a g: app's folder
export const HOLDER = 2; // runs every app
export const FILE = 'settings.conf';
export const SYNC_MS = 300000;
export const PHANTOM = 'phantom_index_empty_disk';
// Every holder keeps file mounts in the folder: fileMountsInFolderFrom at the fleet's floor.
export const AT_THE_FLOOR = { fileMountsInFolderFrom: '8.0.0' };

/** What a volume holds beside its file mount, as [path, contents]. */
export const CONTENTS = {
  nothing: [],
  oneEmptyFile: [['appdata/a.lock', '']],
  emptyFiles: [['appdata/a.lock', ''], ['appdata/b.marker', '']],
  emptyFileNothingNames: [['notes.txt', '']],
  data: [['appdata/world.sav', 'world-1']],
};

/**
 * A fleet whose two holders are on the release.
 * @param {object} hookCtx The before hook's `this`.
 * @param {string} baseTag The release's image tag.
 * @param {object} [fluxapps] Settings of the fleet's `fluxapps` beside its own.
 * @returns {Promise<object>} The environment.
 */
export async function bootReleaseHolders(hookCtx, baseTag, fluxapps = {}) {
  const env = await createTestEnv({
    hookCtx,
    nodes: 3,
    syncthing: 'binary',
    tickerAutostart: false,
    nodeImageTags: { [OTHER]: baseTag, [HOLDER]: baseTag },
    configOverrides: {
      fluxapps: {
        minOutgoing: 1, minIncoming: 1, volumeOperations: { image: executorImageReference() }, ...fluxapps,
      },
    },
  });
  await mirrorExecutorImage();
  await bootAndPeer(env, { minOutbound: 1, minInbound: 1 });
  await Promise.all([OTHER, HOLDER].map((node) => waitFor(() => isDaemonUp(env.clients[node]), {
    timeout: 180000, interval: 3000, label: `syncthing daemon up on node ${node}`,
  })));
  await resetFdm();
  return env;
}

/**
 * One app of the fleet.
 * @param {function(): object} getEnv The suite's environment, once it is made.
 * @param {'r'|'g'|'s'} mode
 * @param {string} contents A key of CONTENTS.
 * @returns {object}
 */
export function releaseVolume(getEnv, mode, contents) {
  const name = `e2erel${mode}${contents.toLowerCase()}${Date.now()}`;
  const files = CONTENTS[contents];
  const app = fileMountHolders(getEnv, { appName: name, file: FILE, syncMs: SYNC_MS });
  const client = (node) => getEnv().clients[node];
  const { folderId, volume } = app;
  const folderType = async (node) => (await getFolders(client(node))).find((folder) => folder.id === folderId)?.type;
  const count = (node, event, decision) => client(node).getDecisionCount(event, folderId, decision);
  // The files beside the file mount that are there with what was put in them.
  const holds = async (node) => (await Promise.all(files.map(async ([path, text]) => (
    (await app.inode(node, path)) !== '' && (await app.read(node, path)) === text)))).every(Boolean);
  const judged = async (node) => {
    // The first pass after a start judges a sending folder: it holds it out as unsafe, or goes on to evaluate it.
    // An `s:` folder that nothing holds is not evaluated as one that receives first: three passes of the monitor decide it.
    if (mode === 's') {
      await lostVolumes(getEnv, SYNC_MS).passes(node, 3);
      return count(node, 'syncthing:folderPass', 'mountUnsafe');
    }
    await waitFor(async () => (await count(node, 'syncthing:folderPass', 'mountUnsafe')) > 0
      || (await count(node, 'syncthing:folderPass', 'evaluated')) >= 3, {
      timeout: SYNC_MS, interval: 2000, label: `${name}: the monitor on node ${node} has judged the folder since the start`,
    });
    return count(node, 'syncthing:folderPass', 'mountUnsafe');
  };
  const refusals = async (node) => (await count(node, 'syncthing:promotionRefused', PHANTOM)) + (await count(node, 'syncthing:seedRefused', PHANTOM));

  /** Installs the app on both holders and puts its contents in place; asserts what the release made of it. */
  async function place() {
    await pushBusybox(name, 'v1');
    const built = await buildSeedableSyncthingApp({
      name, mode, instances: 2, extraMounts: [`f:${FILE}:/etc/${FILE}`],
    });
    await electMaster(name, client(HOLDER).ip);
    await installOnNodes(getEnv(), built, [HOLDER]);
    await waitForUp(client(HOLDER), name, `${name}: runs on its holder`, { timeout: SYNC_MS, interval: 3000 });
    await installOnNodes(getEnv(), built, [OTHER]);
    await waitFor(async () => (await folderType(HOLDER)) === 'sendreceive' && Boolean(await folderType(OTHER)), {
      timeout: SYNC_MS, interval: 3000, label: `${name}: its holder sends, and the other has the folder`,
    });
    if (files.length) {
      const write = files.map(([path, text]) => (text ? `echo ${text} > ${path}` : `touch ${path}`)).join(' && ');
      await app.sh(HOLDER, `cd ${volume} && ${write}`);
      await scanFolder(client(HOLDER), folderId);
      await waitFor(() => holds(OTHER), { timeout: SYNC_MS, interval: 2000, label: `${name}: its files reach the other holder` });
      await waitFor(() => holdsEveryFile(client(OTHER), folderId, files.length + 1), {
        timeout: SYNC_MS, interval: 2000, label: `${name}: the other holder's index lists every file`,
      });
    }
    await waitFor(async () => (await getFolderStatus(client(HOLDER), folderId)).localFiles === files.length + 1, {
      timeout: SYNC_MS, interval: 2000, label: `${name}: its holder's index lists the file mount and its files`,
    });
    expect(await app.inode(HOLDER, FILE), `fixture: ${name}: the file mount at the top`).to.match(/regular empty file$/);
    expect(await app.inode(HOLDER, `file-mounts/${FILE}`), `fixture: ${name}: a file-mounts entry, on the release`).to.equal('');
  }

  /** The holder that ran the app has judged its folder sound since FluxOS started: it still sends and runs. */
  async function runsOn(node) {
    expect(await judged(node), `${name}: passes that held the folder out as one whose data is gone`).to.equal(0);
    expect(await folderType(node), `${name}: the folder`).to.equal('sendreceive');
    expect(await isAppContainerRunning(client(node).container, name), `${name}: the component runs`).to.equal(true);
    expect(await holds(node), `${name}: its files on the holder`).to.equal(true);
  }

  const gone = async (node) => expect((await Promise.all(files.map(([path]) => app.inode(node, path)))).join(''), `fixture: ${name}: its files on the holder that lost them`).to.equal('');
  // The app's files go, and syncthing's temporary files stay: an empty one beside each file
  // lost and beside the file mount under each of its names, as a pull can leave them. The
  // daemon is not watching, so FluxOS judges the folder before a scan finds the loss.
  const temporary = (path) => path.replace(/([^/]+)$/, '.syncthing.$1.tmp');
  const lose = async (node) => {
    await stopWatching(client(node), folderId);
    const left = [FILE, `file-mounts/${FILE}`, ...files.map(([path]) => path)].map(temporary);
    await app.sh(node, `cd ${volume} && rm -f ${files.map(([path]) => path).join(' ')} && for f in ${left.join(' ')}; do [ ! -d $(dirname $f) ] || touch $f; done`);
    await gone(node);
  };
  // Held for it, and its container then stopped or found stopped.
  const stoppedOverPhantom = async (node, mark) => {
    const since = client(node).getEventBuffer().filter((e) => e.id > mark && e.data?.identifier === app.identifier);
    const held = since.find((e) => e.event === 'reconciler:desiredChanged' && e.data.state === 'stopped' && String(e.data.reason).includes(PHANTOM));
    if (!held) return false;
    return since.some((e) => e.id > held.id && e.event === 'reconciler:actuated' && e.data.action === 'stopped')
      || !(await isAppContainerRunning(client(node).container, name));
  };

  return {
    ...app, name, mode, contents, files, folderType, holds, judged, refusals, place, runsOn, lose, stoppedOverPhantom,
  };
}

/**
 * Starts FluxOS again on a node with every holder keeping file mounts in the folder.
 * restoreStartConfig undoes it.
 * @param {object} client
 */
export async function raiseFloor(client) {
  await crashFluxos(client.container, { hold: true });
  await patchConfigAtNextStart(client.container, AT_THE_FLOOR);
  await releaseFluxos(client.container);
}
