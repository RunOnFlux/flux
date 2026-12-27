// Entries nothing names at the top of a replicated app's volume, on real syncthing:
// what a suite puts there on a holder still on the release, and what it reads of
// them on any holder afterwards.
import { expect } from 'chai';
import { waitFor } from './wait.js';
import { getFolders, scanFolder } from './syncthing-real.js';

// The syncthing monitor's pass, held before it reaches any folder.
export const MONITOR_BEFORE_FOLDERS = 'syncthing:afterFolderRead';

export const STRAYS = ['note.txt', 'stray'];

/**
 * @param {function(): object} getEnv The suite's environment, once it is made.
 * @param {object} holders The app's fileMountHolders.
 * @param {number} syncMs How long a change may take to cross.
 * @returns {object}
 */
export function strayEntries(getEnv, holders, syncMs) {
  const {
    identifier, folderId, volume, sh, read, arrives,
  } = holders;
  const client = (node) => getEnv().clients[node];

  // A folder and a file at the top, as a release that leaves the top open lets them be made.
  async function put(node) {
    await sh(node, `mkdir ${volume}/stray && echo x > ${volume}/stray/f.txt && echo y > ${volume}/note.txt`);
    await scanFolder(client(node), folderId);
  }
  const atTop = async (node) => [await read(node, 'stray/f.txt'), await read(node, 'note.txt')];
  const unclaimed = async (node) => [await read(node, 'backup/unclaimed/stray/f.txt'), await read(node, 'backup/unclaimed/note.txt')];
  const reach = async (node) => {
    await arrives(node, 'stray/f.txt', 'x', 'the folder nothing names');
    await arrives(node, 'note.txt', 'y', 'the file nothing names');
  };
  const moves = (node, mark, names = STRAYS) => client(node).getEventBuffer().filter((e) => e.id > mark
    && e.event === 'volume:unclaimedMoved' && e.data?.identifier === identifier && names.some((name) => e.data.names.includes(name)));
  const moved = (node, mark, names = STRAYS) => client(node).waitForEvent(
    'volume:unclaimedMoved', (d) => d.identifier === identifier && names.every((name) => d.names.includes(name)), syncMs, { afterId: mark },
  );
  const folderType = async (node) => (await getFolders(client(node))).find((folder) => folder.id === folderId)?.type;
  // Written into appdata on a holder whose folder sends, it reaches the other only
  // after everything that holder had scanned before it.
  async function crosses(from, to, content) {
    await sh(from, `echo ${content} > ${volume}/appdata/crossed.txt`);
    await scanFolder(client(from), folderId);
    await arrives(to, 'appdata/crossed.txt', content, `what node ${from} wrote after its scan`);
  }
  // The reconciler's passes of the component's volume, whichever copy it found
  // the node to hold. A component's passes run one at a time, so the second to
  // begin since `from` means one has run to its end.
  const COPIES = ['sending', 'received', 'unknown', 'ownOnly'];
  const copyCount = (node, copy) => client(node).getDecisionCount('reconciler:fileMounts', identifier, copy);
  const reconcilePasses = async (node) => (await Promise.all(COPIES.map((copy) => copyCount(node, copy)))).reduce((sum, n) => sum + n, 0);
  const reconciled = (node, from = 0) => waitFor(async () => (await reconcilePasses(node)) >= from + 2, {
    timeout: syncMs, interval: 2000, label: `node ${node}: a reconcile pass of ${identifier} has run to its end`,
  });
  const monitorPasses = (node) => client(node).getDecisionCount('syncthing:folderPass', folderId, 'evaluated');
  const monitored = async (node, times = 2) => {
    const from = await monitorPasses(node);
    await waitFor(async () => (await monitorPasses(node)) >= from + times, {
      timeout: syncMs, interval: 3000, label: `node ${node}: the monitor has passed ${folderId} ${times} more times`,
    });
  };
  const reverts = (node, mark) => client(node).getEventBuffer().filter((e) => e.id > mark
    && e.event === 'syncthing:localChangesReverted' && e.data?.folder === folderId);
  const types = (nodes, wanted, label) => waitFor(async () => {
    const held = await Promise.all(nodes.map(folderType));
    expect(held, label).to.deep.equal(wanted);
    return true;
  }, { timeout: syncMs, interval: 3000, label });

  return {
    put, atTop, unclaimed, reach, moves, moved, crosses, types, reconcilePasses, reconciled, copyCount, monitored, reverts,
  };
}
