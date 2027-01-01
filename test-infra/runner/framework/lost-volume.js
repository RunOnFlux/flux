// A volume that loses its data under a holder of a replicated app, on real syncthing:
// what a suite needs to take the data and syncthing's marker away while the monitor is
// held, to let the monitor through one pass at a time, and to read the hold FluxOS puts
// on the component's data (appsRuntimeState.dataHold) and what each holder's syncthing
// then says of the copy. The monitor is stepped at the one checkpoint the release has
// too, so a suite can run these steps against its product.
import { expect } from 'chai';
import { waitFor } from './wait.js';
import {
  getFolders, getFolderStatus, scanFolder, getDeviceId, getPeerCompletion,
} from './syncthing-real.js';
import { MONITOR_BEFORE_FOLDERS } from './stray-entries.js';
import { pushBusybox } from './registry-helper.js';

export const LOST = 'volumeLostItsData';
export const SAVE = 'appdata/world.sav';
// What the app writes as it stops, and what the other holder saves meanwhile.
export const SAVED_ON_STOP = 'appdata/saved-on-stop.sav';
export const SAVED_BY_PEER = 'appdata/saved-by-peer.sav';

// An app that saves as it stops: asked to stop, it goes on for two seconds, writes a
// file with bytes into its data, and exits.
const SAVES_ON_STOP = ['/bin/busybox', 'sh', '-c',
  'trap "/bin/busybox sleep 2; echo saved-on-stop > /appdata/saved-on-stop.sav; exit 0" TERM; while true; do /bin/busybox sleep 1; done'];

/** Pushes the image of an app that saves as it stops. */
export const pushSavesOnStop = (name) => pushBusybox(name, 'v1', 'busybox', { entrypoint: SAVES_ON_STOP });

/**
 * @param {function(): object} getEnv The suite's environment, once it is made.
 * @param {number} syncMs How long a sync may take.
 * @returns {object} Helpers over apps made by fileMountHolders.
 */
export function lostVolumes(getEnv, syncMs) {
  const client = (node) => getEnv().clients[node];
  const state = async (a, node) => (await getFolderStatus(client(node), a.folderId)).state;
  const folderType = async (a, node) => (await getFolders(client(node))).find((folder) => folder.id === a.folderId)?.type;
  const hasMarker = async (a, node) => (await a.inode(node, '.stfolder')) !== '';
  const has = async (a, node, relative) => (await a.inode(node, relative)) !== '';
  const since = (a, node, mark) => client(node).getEventBuffer().filter((e) => e.id > mark);

  async function holdMonitor(node) {
    await client(node).holdCheckpoint(MONITOR_BEFORE_FOLDERS);
    await waitFor(async () => (await client(node).holdCheckpoint(MONITOR_BEFORE_FOLDERS)).parked.some((entry) => entry.name === MONITOR_BEFORE_FOLDERS), {
      timeout: 60000, interval: 500, label: `node ${node}: the monitor is held before it looks at its folders`,
    });
  }

  /** Lets the monitor on `node` go on from where it is held. */
  const letOn = (node) => client(node).releaseCheckpoint(MONITOR_BEFORE_FOLDERS);

  /** Lets the held monitor run one pass, and holds it before the next. */
  async function onePass(node) {
    const mark = client(node).getLastEventId();
    await letOn(node);
    await client(node).holdCheckpoint(MONITOR_BEFORE_FOLDERS);
    await client(node).waitForEvent('checkpoint:held', (data) => data?.name === MONITOR_BEFORE_FOLDERS, 120000, { afterId: mark });
  }

  /** Resolves once the monitor on `node`, not held, has made `count` more passes; it is left not held. */
  async function passes(node, count) {
    await holdMonitor(node);
    for (let i = 0; i < count; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await onePass(node);
    }
    await letOn(node);
  }

  /**
   * The marker goes and syncthing halts the folder; then every file of the app's data
   * goes. The top of the volume is left fixed, as FluxOS keeps it: syncthing can make
   * no marker there. The monitor, held meanwhile, then makes the one pass that finds the
   * volume so, and is held before the next.
   * @param {object} a The app.
   * @param {number} node The holder.
   * @param {object} [options]
   * @param {function(): Promise<void>} [options.beforeItLooks] Run once the data is gone, before the monitor's pass.
   * @param {boolean} [options.looks] false to leave the monitor held where it is, its pass not made.
   * @returns {Promise<number>} The node's last event id before the monitor looked.
   */
  async function loseDataAndMarker(a, node, { beforeItLooks, looks = true } = {}) {
    await holdMonitor(node);
    await a.sh(node, `chattr -i ${a.volume}; rm -rf ${a.volume}/.stfolder; chattr +i ${a.volume}`);
    expect(await a.topIsFixed(node), `fixture: ${a.name}: the top of its volume is fixed on node ${node}`).to.equal(true);
    await scanFolder(client(node), a.folderId);
    await waitFor(async () => (await state(a, node)) === 'error', { timeout: 60000, interval: 500, label: `${a.name}: syncthing has halted the folder on node ${node}` });
    await a.sh(node, `find ${a.volume}/appdata -mindepth 1 -delete`);
    expect(await a.sh(node, `find ${a.volume}/appdata -mindepth 1 | wc -l`), `fixture: ${a.name}: entries left in its data on node ${node}`).to.equal('0');
    if (beforeItLooks) await beforeItLooks();
    const mark = client(node).getLastEventId();
    if (looks) await onePass(node);
    return mark;
  }

  /** Resolves with the reason the reconciler stopped the component for, once it has since `mark`. */
  async function stopped(a, node, mark) {
    const stop = () => since(a, node, mark)
      .find((e) => e.event === 'reconciler:actuated' && e.data?.identifier === a.identifier && e.data.action === 'stopped');
    await waitFor(() => Boolean(stop()), { timeout: 120000, interval: 500, label: `${a.name}: its component is stopped on node ${node}` });
    return stop().data.reason;
  }

  /** Whether FluxOS has, since `mark`, held the component's data for a lost volume (true) or released that hold (false). */
  const recorded = (a, node, mark, lost) => since(a, node, mark)
    .some((e) => e.event === (lost ? 'dataHold:set' : 'dataHold:released') && e.data?.identifier === a.identifier && e.data.reason === LOST);

  const heldPasses = (a, node) => client(node).getDecisionCount('syncthing:volumeLostItsData', a.folderId, 'held');
  const outcome = (a, node, which) => client(node).getDecisionCount('syncthing:volumeLostItsData', a.folderId, which);
  const reconcilerHolds = (a, node) => client(node).getDecisionCount('reconciler:held', a.identifier, LOST);

  /** Whether FluxOS has, since `mark`, held the component's data for a lost volume and then dropped the node's own index of its folder, in that order. */
  const heldThenIndexDropped = (a, node, mark) => {
    const events = since(a, node, mark);
    const held = events.find((e) => e.event === 'dataHold:set' && e.data?.identifier === a.identifier && e.data.reason === LOST);
    const dropped = events.find((e) => e.event === 'syncthing:ownIndexDropped' && e.data?.folder === a.folderId);
    return Boolean(held && dropped && held.id < dropped.id);
  };

  /** How many of the files it lists the node's syncthing counts as deletions of the node's own. */
  const ownDeletions = async (a, node) => (await getFolderStatus(client(node), a.folderId)).receiveOnlyChangedDeletes;

  /**
   * What `reader`'s syncthing makes of `holder`'s copy: whether it reads as a connected
   * copy that needs nothing, which is what FluxOS takes for a source of the data.
   * @returns {Promise<{whole: boolean, remoteState: string, completion: number, needItems: number, needDeletes: number}>}
   */
  async function readBy(a, reader, holder) {
    const {
      remoteState, completion, needItems, needDeletes,
    } = await getPeerCompletion(client(reader), a.folderId, await getDeviceId(client(holder)));
    return {
      whole: remoteState === 'valid' && completion === 100 && needItems === 0 && needDeletes === 0, remoteState, completion, needItems, needDeletes,
    };
  }

  return {
    state, folderType, hasMarker, has, holdMonitor, letOn, passes, loseDataAndMarker, onePass, stopped, recorded, heldPasses, outcome, reconcilerHolds, heldThenIndexDropped, ownDeletions, readBy, syncMs,
  };
}
